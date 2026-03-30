import OpenAI from "openai";
import { catalogStore } from "./catalog.js";
import { isApplianceModelReply, resolveApplianceKnowledgePatch } from "./applianceResolver.js";
import { resolveCatalogFactReply } from "./facts.js";
import { resolveImageReply } from "./images.js";
import { analyzeMessage, createCategoryState, extractCriteriaForCategory, mergeCriteria, refreshGeneratorAggregateCriteria } from "./nlu.js";
import { buildProductCards } from "./offers.js";
import { findItemById, resolveReferencedCatalogItem } from "./references.js";
import { buildAssistantReply } from "./response.js";
import { buildRouterDecision } from "./router.js";
import { detectSearchRankingCriterion, searchCatalog } from "./retrieval.js";
import { looksLikeSparePartsFollowUp } from "./spareParts.js";
import { pickVerifiedUsbCandidates } from "./verification.js";
import { includesAny, normalizeText, toPrettyPrice, tokenize } from "./text.js";
import { createEmptyStructuredConversationState } from "./types.js";
import type {
  CatalogItem,
  CategoryConversationState,
  ChatCategory,
  ChatIntent,
  ChatTurnResult,
  PendingQuestionFact,
  RankingCriterion,
  SearchCandidate,
  SearchResult,
  SessionData,
  SearchCriteria,
  ShortlistStrategy,
} from "./types.js";

export type { SessionData } from "./types.js";

type HandleMessageInput = {
  message: string;
  session: SessionData;
};

function getCategoryState(session: SessionData, category: ChatCategory) {
  if (!session.categories[category]) {
    session.categories[category] = createCategoryState();
  }

  return session.categories[category]!;
}

function shouldPreferStickyCategory(
  message: string,
  detectedCategory: ChatCategory,
  session: SessionData,
): boolean {
  const stickyCategory = session.stickyCategory;
  if (stickyCategory === "general" || detectedCategory === stickyCategory) {
    return false;
  }

  const normalized = normalizeText(message);

  if (stickyCategory === "spare_parts" && detectedCategory !== "spare_parts" && looksLikeSparePartsFollowUp(normalized)) {
    return true;
  }

  const explicitSwitchCues: Record<Exclude<ChatCategory, "general">, string[]> = {
    generator: ["generator", "elektrostanc", "invertor", "avr"],
    plate: ["vibroplit"],
    rammer: ["vibrotramb", "rammer"],
    cutter: ["benzorez", "shvonarez", "rezchik"],
    diamond: ["disk", "almaz", "koronk"],
    rebar: ["armatur"],
    spare_parts: ["zapchast", "artikul", "raskhodnik", "komplektuyush"],
  };

  const mentionsAnotherDomain = Object.entries(explicitSwitchCues).some(
    ([category, cues]) => category !== stickyCategory && cues.some((cue) => normalized.includes(cue)),
  );

  if (mentionsAnotherDomain) {
    return false;
  }

  const shortContextualFollowUp =
    tokenize(normalized).length <= 7 ||
    includesAny(normalized, [
      "pochemu",
      "zachem",
      "sravni",
      "podeshevle",
      "potishe",
      "eshche",
      "pokazhi",
      "ostav",
      "beru",
      "etot",
      "eti",
      "etih",
      "prezentaci",
      "nazvanie",
      "plyusy",
      "preimushch",
    ]);

  if (shortContextualFollowUp) {
    return true;
  }

  if (
    stickyCategory === "generator" &&
    !includesAny(normalized, ["vibroplit", "vibrotramb", "benzorez", "shvonarez", "almaz", "armatur"]) &&
    includesAny(normalized, [
      "nasos",
      "holodilnik",
      "lampoch",
      "svet",
      "kotel",
      "rezerv",
      "dom",
      "dach",
      "garazh",
      "dizel",
      "benzin",
      "gaz",
      "usb",
      "avr",
      "invert",
      "shum",
      "sosedi",
      "ruchn",
      "elektrostarter",
      "elektrostart",
      "avtozapusk",
      "deshevle",
      "podeshevle",
      "byudzhet",
      "zapas",
      "nadezh",
      "kvt",
      "kw",
      "ssylk",
      "oformlen",
      "schet",
      "220",
      "380",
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
    ])
  ) {
    return true;
  }

  const stickyState = session.categories[stickyCategory];
  if (
    stickyCategory === "generator" &&
    stickyState?.askedFieldKeys.includes("generator_load") &&
    !stickyState.criteria.applianceSummary.length &&
    !includesAny(normalized, ["vibroplit", "vibrotramb", "benzorez", "shvonarez", "almaz", "armatur"])
  ) {
    return true;
  }

  return false;
}

function trimHistory(session: SessionData): void {
  session.history = session.history.slice(-12);
  session.seenItemIds = session.seenItemIds.slice(-18);
}

function updateStructuredState(
  session: SessionData,
  message: string,
  category: ChatCategory,
  intent: ChatIntent,
  criteria: ReturnType<typeof createCategoryState>["criteria"],
  topicScope: "on_topic" | "adjacent" | "offtopic",
  result?: SearchResult,
): void {
  session.structured = buildRouterDecision({
    category,
    intent,
    topicScope,
    query: message,
    criteria,
    session,
    result,
  });
}

function isUnknownPumpReply(message: string): boolean {
  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "ne znayu",
    "ne pomnyu",
    "bez modeli",
    "model ne znayu",
    "moshchnost ne znayu",
    "tochno ne znayu",
  ]);
}

function isUnknownGeneratorLoadReply(message: string): boolean {
  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "ne znayu eshche",
    "poka ne znayu",
    "ya ne znayu chto budet rabotat",
    "ne znayu chto budet rabotat",
    "eshche ne opredelilsya",
    "eshche ne opredelilas",
    "poka ne opredelilsya",
    "poka ne opredelilas",
    "ne opredelilsya",
    "ne opredelilas",
    "ne reshil eshche",
    "ne reshil",
  ]);
}

function hasHardFilterPatch(patch: Partial<SearchCriteria>): boolean {
  const hasValue = <T>(value: T | null | undefined): boolean => value !== null && value !== undefined;

  return Boolean(
    patch.brands?.length ||
      patch.fuels?.length ||
      patch.mentionedModels?.length ||
      hasValue(patch.budgetMin) ||
      hasValue(patch.budgetMax) ||
      hasValue(patch.targetPowerKw) ||
      hasValue(patch.minPowerKw) ||
      hasValue(patch.maxPowerKw) ||
      hasValue(patch.phases) ||
      hasValue(patch.voltage) ||
      patch.needsUsbOutput === true ||
      patch.needsInverter === true ||
      patch.needsAvr === true ||
      patch.wantsCanopy === true ||
      patch.wantsContainer === true
  );
}

function shouldReuseCandidatePool(
  category: ChatCategory,
  rankingCriterion: RankingCriterion | null,
  patch: Partial<SearchCriteria>,
  session: SessionData,
): boolean {
  if (category !== "generator" || rankingCriterion === null) {
    return false;
  }

  if (rankingCriterion === "more_options") {
    return false;
  }

  if (hasHardFilterPatch(patch)) {
    return false;
  }

  const state = session.categories[category];
  return Boolean(state?.candidatePool.length);
}

function hasConcreteShortlistContext(session: SessionData, category: ChatCategory): boolean {
  if (category === "general") {
    return false;
  }

  const state = session.categories[category];
  return Boolean(state?.lastRecommendedIds.length || state?.currentShortlist.length);
}

function shouldRelaxGeneratorBudget(message: string, category: ChatCategory, session: SessionData): boolean {
  if (category !== "generator") {
    return false;
  }

  const criteria = session.categories.generator?.criteria;
  if (!criteria || criteria.budgetMax === null) {
    return false;
  }

  const normalized = normalizeText(message);
  const mentionsNewBudgetNumber = /\d+(?:[.,]\d+)?\s*(?:tys|tysyach|t\.r|r|rub|₽)/.test(normalized);
  const flexibilityCue = includesAny(normalized, [
    "gotov podnyatsya po byudzhetu",
    "gotov podnyat byudzhet",
    "gotov doplatit",
    "gotov dobavit po byudzhetu",
    "mogu podnyat byudzhet",
    "mogu doplatit",
    "esli eto dast spokoystvie",
    "esli eto dast zapas",
    "vazhnee nadezhnost",
    "bolyee nadezhnyy variant",
  ]);

  return flexibilityCue && !mentionsNewBudgetNumber;
}

function applyGeneratorFollowUpCriteriaPatch(
  message: string,
  category: ChatCategory,
  session: SessionData,
  patch: Partial<SearchCriteria>,
): Partial<SearchCriteria> {
  if (category !== "generator") {
    return patch;
  }

  const normalized = normalizeText(message);
  const nextPatch: Partial<SearchCriteria> = { ...patch };

  if (shouldRelaxGeneratorBudget(message, category, session)) {
    nextPatch.budgetMin = null;
    nextPatch.budgetMax = null;
    nextPatch.preferBudget = false;
    nextPatch.preferPremium = true;
  }

  if (includesAny(normalized, ["220", "odnofaz", "1 faz", "1f", "ne trehfaz", "ne 380"])) {
    nextPatch.voltage = 220;
    nextPatch.phases = 1;
    nextPatch.voltageConfirmed = true;
  } else if (includesAny(normalized, ["380", "trehfaz", "3 faz", "3f"])) {
    nextPatch.voltage = 380;
    nextPatch.phases = 3;
    nextPatch.voltageConfirmed = true;
  }

  const tentativeSimultaneous = includesAny(normalized, ["navern", "mozhet byt", "skoree", "primerno", "vozmozhno", "pokhozh", "poka"]);

  if (includesAny(normalized, ["ne odnovremen", "po otdelnosti", "po otdelno", "po ocheredi", "otdelno", "ne srazu"])) {
    nextPatch.simultaneousLoadConfirmed = false;
  } else if (!tentativeSimultaneous && includesAny(normalized, ["odnovremen", "vmeste", "srazu"])) {
    nextPatch.simultaneousLoadConfirmed = true;
  }

  return nextPatch;
}

function isAffirmativeReply(normalized: string): boolean {
  const compact = normalized.trim();
  return /^(da|aga|ok|okay|yes)$/.test(compact);
}

function isNegativeReply(normalized: string): boolean {
  const compact = normalized.trim();
  return /^(net|no)$/.test(compact);
}

function isExplainCurrentChoiceFollowUp(normalized: string): boolean {
  if (
    includesAny(normalized, [
      "pochemu tolko",
      "pochemu vsego",
      "pochemu eti",
      "pochemu imenno eti",
      "invertor",
      "invertorn",
      "benzinovyy",
      "dizel",
      "variant",
      "sravni",
      "raznica",
    ])
  ) {
    return false;
  }

  return (
    tokenize(normalized).length <= 5 &&
    includesAny(normalized, [
      "pochemu",
      "zachem",
      "rasskazhi",
      "rasskazhite",
      "obyasni",
      "obyasnite",
      "pochemu etot",
      "pochemu ego",
      "pochemu imenno etot",
      "pochemu vybrali ego",
      "po kakoy logike",
    ])
  );
}

function isGeneratorPowerDirectionFollowUp(
  message: string,
  category: ChatCategory,
  session: SessionData,
): boolean {
  if (category !== "generator" || (!hasConcreteShortlistContext(session, category) && session.structured.domain !== "generators")) {
    return false;
  }

  const normalized = normalizeText(message);
  const powerMentions = [...normalized.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:kvt|kw|vt|w)/g)];

  return (
    powerMentions.length >= 2 &&
    includesAny(normalized, ["v kakuyu storonu smotret", "hvatit za glaza", "slabuyu model", "potom pozhalet"])
  );
}

function isGeneratorThreeWayComparisonFollowUp(
  message: string,
  category: ChatCategory,
  session: SessionData,
): boolean {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);
  return (
    includesAny(normalized, ["samyy deshevyy", "samyy byudzhetnyy", "optimalnyy", "balansu", "s zapasom"]) &&
    includesAny(normalized, ["raznic", "pokazhite", "sravni", "po moey zadache"])
  );
}

function isGeneratorTradeoffFollowUp(
  message: string,
  category: ChatCategory,
  session: SessionData,
): boolean {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "glavnyy plyus",
    "glavnyy kompromiss",
    "chto menya mozhet razdrazhat",
    "cherez polgoda",
    "bez marketinga",
  ]);
}

function isGeneratorPersonalPickFollowUp(
  message: string,
  category: ChatCategory,
  session: SessionData,
): boolean {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "vy by lichno",
    "vy by vzyali sebe",
    "vy by vybrali sebe",
    "esli by vy podbirali",
    "ne lish by prodat",
    "a sebe",
    "lichno ostavili pervym",
    "ostavili pervym",
    "bez marketinga",
  ]);
}

function isGeneratorShortlistLogicFollowUp(
  message: string,
  category: ChatCategory,
  session: SessionData,
): boolean {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "pochemu vy pokazyvaete tolko",
    "pochemu tolko 2",
    "pochemu tolko 3",
    "na sayte zhe generatorov bolshe",
    "eto realno luchshie",
    "prosto pervye popavshiesya",
    "po kakoy logike",
    "kak vy otseivaete",
    "logike vy otseivaete",
  ]);
}

function derivePendingQuestionFacts(
  category: ChatCategory,
  criteria: SearchCriteria,
  askedFieldKey: string | null,
): PendingQuestionFact[] {
  if (!askedFieldKey) {
    return [];
  }

  if (category === "generator") {
    if (askedFieldKey === "generator_load") {
      return ["application", "generator_load"];
    }

    if (askedFieldKey === "generator_priority") {
      return ["priority"];
    }

    if (askedFieldKey === "generator_mandatory") {
      const facts: PendingQuestionFact[] = [];
      const hasPump = criteria.applianceSummary.some((entry) => normalizeText(entry).includes("nasos"));

      if (hasPump && criteria.pumpDetailsConfirmed === null) {
        facts.push("pump_details");
      }

      if (criteria.voltageConfirmed !== true) {
        facts.push("voltage");
      }

      if (criteria.simultaneousLoadConfirmed === null) {
        facts.push("simultaneous_load");
      }

      if (criteria.applications.includes("rezerv") && criteria.needsAutostart === null) {
        facts.push("autostart");
      }

      return facts;
    }
  }

  switch (askedFieldKey) {
    case "plate_surface":
      return ["surface"];
    case "diamond_material_diameter":
      return ["material", "diameter"];
    case "diamond_material":
      return ["material"];
    case "diamond_diameter":
      return ["diameter"];
    case "spare_part_identifier":
      return ["part_identifier"];
    case "spare_part_equipment_model":
      return ["equipment_model"];
    default:
      return [];
  }
}

function clearPendingQuestionState(categoryState: CategoryConversationState): void {
  categoryState.pendingQuestionKey = null;
  categoryState.pendingQuestionText = null;
  categoryState.pendingQuestionFacts = [];
}

function updatePendingQuestionState(
  categoryState: CategoryConversationState,
  category: ChatCategory,
  result: SearchResult,
): void {
  if (result.status !== "clarify" || !result.askedFieldKey || !result.nextQuestion) {
    clearPendingQuestionState(categoryState);
    return;
  }

  categoryState.pendingQuestionKey = result.askedFieldKey;
  categoryState.pendingQuestionText = result.nextQuestion;
  categoryState.pendingQuestionFacts = derivePendingQuestionFacts(category, categoryState.criteria, result.askedFieldKey);
}

function buildPendingQuestionFollowUpReply(
  message: string,
  category: ChatCategory,
  categoryState: CategoryConversationState,
): string | null {
  const pendingFacts = categoryState.pendingQuestionKey
    ? derivePendingQuestionFacts(category, categoryState.criteria, categoryState.pendingQuestionKey)
    : categoryState.pendingQuestionFacts;

  if (category !== "generator" || !pendingFacts.length) {
    return null;
  }

  const normalized = normalizeText(message);

  if (
    categoryState.pendingQuestionKey === "generator_load" &&
    !categoryState.criteria.applianceSummary.length &&
    isUnknownGeneratorLoadReply(message)
  ) {
    const scenarioIntro = categoryState.criteria.applications.length
      ? "Это нормально: если точного списка потребителей пока нет, можно идти не от ваттов из головы, а от типового сценария."
      : "Это нормально: если точного списка потребителей пока нет, можно сначала сузить задачу по сценарию, а не пытаться сразу назвать все приборы.";
    const scenarioBundles = categoryState.criteria.applications.includes("stroyka")
      ? "Для стройки обычно удобно выбрать один из трех уровней: 1) только освещение и легкий инструмент; 2) базовый рабочий набор под болгарку, перфоратор и прожектор; 3) вариант с запасом, если часть нагрузки может стартовать одновременно."
      : "Для дома или дачи обычно удобно выбрать один из трех уровней: 1) базовый резерв — свет, роутер, холодильник; 2) резерв с водой или отоплением — добавить насос или котел; 3) расширенный резерв — чтобы периодически включать еще чайник, микроволновку или инструмент.";
    const nextStep = categoryState.criteria.applications.length
      ? "Подскажите, пожалуйста, какой из этих сценариев вам ближе хотя бы примерно, и я уже от него соберу подбор и объясню, где беру ориентировочную мощность и где нужен запас."
      : "Чтобы не гадать вслепую, подскажите хотя бы направление: это дом или дача, стройка или резерв, и какой сценарий ближе — базовый минимум, вариант с насосом/котлом или вариант с запасом под еще одну нагрузку?";

    return [scenarioIntro, scenarioBundles, nextStep].join("\n\n");
  }

  if (pendingFacts.includes("simultaneous_load") && isAffirmativeReply(normalized)) {
    return [
      "Понял, одновременная работа у вас есть.",
      "Тогда подскажите, пожалуйста, какие именно приборы из этого будут работать одновременно, чтобы я не промахнулся по пусковому пику и не посчитал генератор вслепую?",
    ].join("\n\n");
  }

  if (pendingFacts.includes("voltage") && (isAffirmativeReply(normalized) || isNegativeReply(normalized))) {
    return [
      "Понял, но по напряжению здесь нужен не ответ «да/нет», а точный вариант.",
      "Подскажите, пожалуйста, у вас все 220 В или есть 380 В?",
    ].join("\n\n");
  }

  if (pendingFacts.includes("priority") && isAffirmativeReply(normalized)) {
    return [
      "Понял, но здесь нужен не общий ответ «да», а сам приоритет.",
      "Подскажите, что важнее именно для вас: подешевле, потише или с более спокойным запасом?",
    ].join("\n\n");
  }

  return null;
}

function buildPendingQuestionReminder(category: ChatCategory, categoryState: CategoryConversationState): string | null {
  const pendingFacts = categoryState.pendingQuestionKey
    ? derivePendingQuestionFacts(category, categoryState.criteria, categoryState.pendingQuestionKey)
    : categoryState.pendingQuestionFacts;

  if (category !== "generator" || !pendingFacts.length) {
    return null;
  }

  const needsPumpDetails = pendingFacts.includes("pump_details");
  const needsVoltage = pendingFacts.includes("voltage");
  const needsSimultaneous = pendingFacts.includes("simultaneous_load");
  const needsAutostart = pendingFacts.includes("autostart");

  if (needsPumpDetails && needsVoltage && needsSimultaneous) {
    return "Чтобы потом вернуться к подбору без промаха, осталось уточнить тип или мощность насоса, 220/380 В и что у вас работает одновременно.";
  }

  if (needsPumpDetails && needsSimultaneous) {
    return "Чтобы потом вернуться к подбору без промаха, осталось уточнить тип или мощность насоса и что у вас работает одновременно.";
  }

  if (needsPumpDetails && needsVoltage) {
    return "Чтобы потом вернуться к подбору без промаха, осталось уточнить тип или мощность насоса и у вас все 220 В или есть 380 В.";
  }

  if (needsVoltage && needsSimultaneous) {
    return "Чтобы потом вернуться к подбору без промаха, осталось уточнить, у вас все 220 В или есть 380 В, и что будет работать одновременно.";
  }

  if (needsPumpDetails) {
    return "Чтобы потом вернуться к подбору без промаха, осталось уточнить тип или мощность насоса.";
  }

  if (needsVoltage) {
    return "Чтобы потом вернуться к подбору без промаха, осталось уточнить, у вас все 220 В или есть 380 В.";
  }

  if (needsSimultaneous) {
    return "Чтобы потом вернуться к подбору без промаха, осталось уточнить, что у вас будет работать одновременно.";
  }

  if (needsAutostart) {
    return "Чтобы потом вернуться к подбору без промаха, осталось уточнить, нужен ли автозапуск.";
  }

  return null;
}

function derivePendingCriteriaPatch(
  message: string,
  category: ChatCategory,
  categoryState: CategoryConversationState,
): Partial<SearchCriteria> {
  if (category !== "generator" || !categoryState.pendingQuestionKey) {
    return {};
  }

  const normalized = normalizeText(message);
  const pendingFacts = derivePendingQuestionFacts(category, categoryState.criteria, categoryState.pendingQuestionKey);
  const patch: Partial<SearchCriteria> = {};

  if (pendingFacts.includes("voltage")) {
    const explicitlyNotThreePhase = includesAny(normalized, ["ne trehfaz", "ne 380"]);

    if (includesAny(normalized, ["220", "odnofaz", "1 faz", "1f"]) || explicitlyNotThreePhase) {
      patch.voltage = 220;
      patch.phases = 1;
      patch.voltageConfirmed = true;
    } else if (includesAny(normalized, ["380", "trehfaz", "3 faz", "3f"])) {
      patch.voltage = 380;
      patch.phases = 3;
      patch.voltageConfirmed = true;
    }
  }

  if (pendingFacts.includes("simultaneous_load")) {
    const tentativeSimultaneous = includesAny(normalized, ["navern", "mozhet byt", "skoree", "primerno", "vozmozhno", "pokhozh", "poka"]);

    if (!tentativeSimultaneous && includesAny(normalized, ["vmeste", "odnovremen", "srazu", "rabotayut vmeste"])) {
      patch.simultaneousLoadConfirmed = true;
    } else if (
      !tentativeSimultaneous &&
      includesAny(normalized, [
        "otdelno",
        "po ocheredi",
        "po otdelnosti",
        "ne srazu",
        "ne odnovremen",
        "redko",
        "tolko inogda",
      ])
    ) {
      patch.simultaneousLoadConfirmed = false;
    }
  }

  if (pendingFacts.includes("autostart")) {
    if (includesAny(normalized, ["avtozapusk ne nuzhen", "bez avtozapuska", "ne nuzhen avtozapusk"])) {
      patch.needsAutostart = false;
    } else if (includesAny(normalized, ["avtozapusk", "ats", "avtomatich"])) {
      patch.needsAutostart = true;
    }
  }

  if (pendingFacts.includes("priority")) {
    if (includesAny(normalized, ["deshev", "byudzhet", "ekonom"])) {
      patch.preferBudget = true;
    }

    if (includesAny(normalized, ["potishe", "tishe", "shum", "kompakt"])) {
      patch.needsQuiet = true;
    }

    if (includesAny(normalized, ["rezerv", "spokoyn", "zapas", "nadezhn", "uverenn"])) {
      patch.preferPremium = true;
    }
  }

  if (pendingFacts.includes("pump_details")) {
    if (includesAny(normalized, ["skvazhin", "drenazh", "cirkulyacion", "cirkulyatsion"])) {
      patch.pumpDetailsConfirmed = true;
    } else if (/\b\d+(?:[.,]\d+)?\s*(?:kvt|kw|vt|w)\b/.test(normalized)) {
      patch.pumpDetailsConfirmed = true;
    } else if (isUnknownPumpReply(message)) {
      patch.pumpDetailsConfirmed = false;
    }
  }

  return patch;
}

function getFocusedCatalogItem(message: string, category: ChatCategory, session: SessionData): CatalogItem | null {
  if (category === "general") {
    return null;
  }

  const categoryState = session.categories[category];
  if (!categoryState) {
    return null;
  }

  return (
    resolveReferencedCatalogItem(message, category, session, catalogStore) ||
    (categoryState.selectedItemId ? findItemById(catalogStore, categoryState.selectedItemId) : null) ||
    (categoryState.lastRecommendedIds[0] ? findItemById(catalogStore, categoryState.lastRecommendedIds[0]) : null)
  );
}

function isExplicitModelChoiceFollowUp(message: string, category: ChatCategory, session: SessionData): boolean {
  if (category === "general" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);
  const focused = resolveReferencedCatalogItem(message, category, session, catalogStore);

  if (!focused) {
    return false;
  }

  if (
    message.includes("?") ||
    includesAny(normalized, ["pochemu", "obyasni", "rasskazhi", "sravni", "v chem raznica", "chey", "skolko"])
  ) {
    return false;
  }

  return includesAny(normalized, [
    "hochu",
    "beru",
    "berem",
    "vybirayu",
    "ostanovilsya",
    "ostanovilsja",
    "vozmu",
    "beru etot",
    "davaite etot",
  ]);
}

function isGeneratorNonSimultaneousFollowUp(message: string, category: ChatCategory, session: SessionData): boolean {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);

  return includesAny(normalized, [
    "ne srazu",
    "ne vse srazu",
    "ne budu vse srazu",
    "budu ne srazu",
    "po otdelnosti",
    "po otdelno",
    "po ocheredi",
    "ne odnovremen",
  ]);
}

function isGeneratorRareStartingLoadFollowUp(message: string, category: ChatCategory, session: SessionData): boolean {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);
  return (
    includesAny(normalized, ["redko", "izredka", "ne postoyanno", "tolko inogda"]) &&
    includesAny(normalized, ["nasos", "kompressor", "holodilnik", "morozilk"])
  );
}

function isGeneratorCompatibilityTrustFollowUp(message: string, category: ChatCategory, session: SessionData): boolean {
  if (category !== "generator" || (!hasConcreteShortlistContext(session, category) && session.structured.domain !== "generators")) {
    return false;
  }

  const normalized = normalizeText(message);
  const mentionsBoiler = /kotel|kotla|kotlu|kotle|kotlom|kotlov/.test(normalized);
  const mentionsBoilerOrCompatibility =
    mentionsBoiler ||
    includesAny(normalized, ["podoydet", "sovmestim", "bez modeli", "model ne znayu", "ne sovrete", "tochno", "garanti"]) ||
    /baxi|buderus|protherm|vaillant|viessmann|ariston/.test(normalized);

  const asksForHonestAnswer =
    message.includes("?") || includesAny(normalized, ["ne sovrete", "chestno", "tochno", "garanti"]);

  return mentionsBoilerOrCompatibility && asksForHonestAnswer;
}

function isGeneratorPowerSizingObjection(message: string, category: ChatCategory, session: SessionData): boolean {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "vprityk",
    "lishniy zapas",
    "pochemu vy ne soglasny",
    "pochemu ne soglasny",
    "obyasnite logiku",
    "obyasni logiku",
  ]);
}

function isGeneratorAvrMythFollowUp(message: string, category: ChatCategory, session: SessionData): boolean {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);
  return (
    normalized.includes("avr") &&
    includesAny(normalized, [
      "reshaet",
      "lyuboy",
      "podoydet",
      "hvatit",
      "dostatochno",
      "garanti",
      "zakryt vopros",
    ])
  );
}

function isClosingSummaryRequest(message: string, category: ChatCategory, session: SessionData): boolean {
  if (category === "general" || !hasConcreteShortlistContext(session, category)) {
    return false;
  }

  const normalized = normalizeText(message);

  return (
    includesAny(normalized, [
      "itog dlya menedzhera",
      "korotkiy itog",
      "kratkiy itog",
      "chto ya dolzhen skazat menedzheru",
      "s chem ya pridu k menedzheru",
      "sformuliruyte korotko",
      "pri zakaze",
    ]) &&
    includesAny(normalized, ["menedzher", "itog", "korotko", "kratkiy", "zakaz"])
  );
}

function buildGeneratorStaggeredLoadReply(
  message: string,
  category: ChatCategory,
  session: SessionData,
): string | null {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return null;
  }

  const categoryState = session.categories[category];
  const first = categoryState?.currentShortlist[0]?.item || null;
  const second = categoryState?.currentShortlist[1]?.item || null;

  if (!categoryState || !first) {
    return null;
  }

  const running =
    categoryState.criteria.estimatedRunningKw !== null
      ? `Рабочую нагрузку я у вас сейчас держу около ${categoryState.criteria.estimatedRunningKw} кВт`
      : null;
  const peak =
    categoryState.criteria.estimatedPeakKw !== null
      ? `самый жесткий пусковой пик был около ${categoryState.criteria.estimatedPeakKw} кВт`
      : null;
  const firstPrice = toPrettyPrice(first.priceValue, first.priceText);
  const secondPrice = second ? toPrettyPrice(second.priceValue, second.priceText) : null;
  const normalized = normalizeText(message);
  const rarePumpQuestion =
    includesAny(normalized, ["redko", "izredka", "ne postoyanno", "tolko inogda"]) &&
    includesAny(normalized, ["nasos", "kompressor", "holodilnik", "morozilk"]);

  if (rarePumpQuestion) {
    return [
      "Если насос включается редко, это правда позволяет спокойнее смотреть на постоянную нагрузку, но полностью убирать его из расчета все равно нельзя.",
      [running, peak].filter(Boolean).join(", ")
        ? `${[running, peak].filter(Boolean).join(", ")}, и генератор все равно должен без срыва переживать тот момент, когда насос все-таки стартует.`
        : "Даже при редком запуске генератор должен переживать сам старт насоса, а не только спокойную работу остальной бытовой нагрузки.",
      `Поэтому базовым вариантом у меня все равно остается ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}: здесь есть шанс сэкономить, но без ухода в заведомо слабый класс.`,
      second
        ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} держу рядом как более спокойный запас по резерву, если захотите меньше компромиссов по пуску.`
        : null,
      "Если хотите, следующим сообщением пересоберу shortlist именно под редкий запуск насоса и отдельно покажу, где экономия еще остается безопасной.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return [
    "Если не все будет запускаться сразу, расчет можно держать ближе к реальной рабочей нагрузке, а не к самому жесткому пусковому сценарию.",
    [running, peak].filter(Boolean).join(", ")
      ? `${[running, peak].filter(Boolean).join(", ")}, и в таком режиме запас уже можно брать спокойнее, без лишней переплаты.`
      : null,
    `Из текущего shortlist базовым вариантом тогда можно держать ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}: для поочередного запуска он выглядит уместно и без лишнего перебора.`,
    second
      ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} оставляю рядом как более спокойный вариант по резерву, если захотите чуть больше запаса на будущее.`
      : null,
    "Если хотите, следующим сообщением пересоберу shortlist именно под поочередный запуск и отдельно покажу, где уже начинается лишняя переплата за запас.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
function buildFocusedOptionExplanationReply(
  message: string,
  category: ChatCategory,
  session: SessionData,
): string | null {
  if (!hasConcreteShortlistContext(session, category)) {
    return null;
  }

  const categoryState = session.categories[category];
  const focused = getFocusedCatalogItem(message, category, session);

  if (!categoryState || !focused) {
    return null;
  }

  const focusedCandidate =
    categoryState.currentShortlist.find((candidate) => candidate.item.id === focused.id) ||
    categoryState.candidatePool.find((candidate) => candidate.item.id === focused.id) ||
    null;
  const alternative = categoryState.currentShortlist.find((candidate) => candidate.item.id !== focused.id)?.item || null;
  const price = toPrettyPrice(focused.priceValue, focused.priceText);
  const running =
    category === "generator" && categoryState.criteria.estimatedRunningKw !== null
      ? `Рабочая нагрузка у вас сейчас около ${categoryState.criteria.estimatedRunningKw} кВт`
      : null;
  const peak =
    category === "generator" && categoryState.criteria.estimatedPeakKw !== null
      ? `пусковой пик около ${categoryState.criteria.estimatedPeakKw} кВт`
      : null;
  const reasons = focusedCandidate?.reasons.slice(0, 3) || [];

  return [
    `Если смотреть именно на ${focused.name}${price ? ` за ${price}` : ""}, держу его в фокусе не случайно.`,
    reasons.length
      ? `По текущей задаче он выглядит уместно, потому что ${reasons.join("; ")}.`
      : "По текущей задаче он выглядит уместно как один из наиболее точных вариантов из текущего shortlist.",
    [running, peak].filter(Boolean).join(", ") ? `${[running, peak].filter(Boolean).join(", ")}.` : null,
    alternative
      ? `Рядом в shortlist у меня остается ${alternative.name}, если захотите отдельно сравнить цену, запас или формат исполнения.`
      : null,
    "Если хотите, следующим сообщением коротко сравню его с ближайшей альтернативой или скажу, в каком месте здесь уже начинается лишняя переплата.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
function buildClosingSummaryReply(message: string, category: ChatCategory, session: SessionData): string | null {
  if (!isClosingSummaryRequest(message, category, session)) {
    return null;
  }

  const categoryState = session.categories[category];
  const selected = getFocusedCatalogItem(message, category, session);
  if (!categoryState || !selected) {
    return null;
  }

  const criteria = categoryState.criteria;
  const price = toPrettyPrice(selected.priceValue, selected.priceText);
  const application =
    criteria.applications.includes("rezerv")
      ? "для дома как резерв"
      : criteria.applications.includes("dom")
        ? "для дома / дачи"
        : criteria.applications.includes("garazh")
          ? "для гаража"
          : criteria.applications.includes("stroyka")
            ? "для стройки"
            : "под ваш сценарий";
  const loads = criteria.applianceSummary.slice(0, 5).join(", ");
  const voltage = criteria.phases === 3 ? "380 В" : criteria.voltageConfirmed === true ? "220 В" : null;
  const autostart =
    criteria.needsAutostart === true ? "автозапуск желателен" : criteria.needsAutostart === false ? "автозапуск не нужен" : null;
  const budgetCap = toPrettyPrice(criteria.budgetMax, null);

  return [
    `Менеджеру можно написать так: нужен генератор ${application}${voltage ? `, ${voltage}` : ""}${loads ? `, из нагрузки ${loads}` : ""}${autostart ? `, ${autostart}` : ""}${budgetCap ? `, бюджет до ${budgetCap}` : ""}.`,
    `Остановился на ${selected.name}${price ? ` за ${price}` : ""}, потому что эта модель закрывает текущий сценарий без ухода в слишком слабый или избыточный класс.`,
    `Для быстрого оформления можно сразу отправить ссылку на карточку: ${selected.url}.`,
  ].join("\n\n");
}

function joinHumanParts(parts: string[]): string {
  if (!parts.length) {
    return "";
  }

  if (parts.length === 1) {
    return parts[0]!;
  }

  if (parts.length === 2) {
    return `${parts[0]} и ${parts[1]}`;
  }

  return `${parts.slice(0, -1).join(", ")} и ${parts[parts.length - 1]}`;
}

function shortLoadLabel(entry: string): string {
  return entry
    .split(":")[0]
    ?.replace(/\s*\d+\s*шт\.?/gi, "")
    .replace(/\s+/g, " ")
    .trim() || entry.trim();
}

function extractWarrantyText(item: CatalogItem): string | null {
  for (const spec of item.rawSpecs || []) {
    if (includesAny(normalizeText(spec.label), ["garanti"])) {
      return spec.value.trim();
    }
  }

  const normalized = normalizeText(item.searchableText || "");
  const match = normalized.match(/garanti\w*(?: proizvoditelya)?\s+(\d+)\s*(mesyac\w*|god\w*|let)/);

  if (!match) {
    return null;
  }

  const [, amount, unitRaw] = match;
  const unit = unitRaw.startsWith("god") || unitRaw.startsWith("let") ? "г." : "мес.";
  return `${amount} ${unit}`;
}

function buildFocusedGeneratorWarrantyReply(message: string, category: ChatCategory, session: SessionData): string | null {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return null;
  }

  const normalized = normalizeText(message);
  if (!includesAny(normalized, ["garanti", "garantiya", "garantii"])) {
    return null;
  }

  const item = getFocusedCatalogItem(message, category, session);
  if (!item) {
    return null;
  }

  const warranty = extractWarrantyText(item);
  return warranty
    ? `${item.name}: по карточке гарантия указана как ${warranty}.\n\nЕсли хотите, следующим сообщением могу сказать расход топлива, тип запуска или коротко сравнить его со вторым вариантом.`
    : `По ${item.name} гарантию в открытой карточке сейчас надежно не вижу и не хочу выдумывать цифру.\n\nЕсли хотите, следующим сообщением скажу расход топлива, тип запуска или дам ссылку на карточку товара.`;
}

function buildGeneratorMythConsultationReply(message: string, category: ChatCategory): string | null {
  if (category !== "generator") {
    return null;
  }

  const normalized = normalizeText(message);

  if (
    normalized.includes("avr") &&
    (includesAny(normalized, ["lyuboy", "lyubaya", "lyuboe"]) ||
      (includesAny(normalized, ["znakom", "skazal"]) && includesAny(normalized, ["podoydet", "hvatit"])))
  ) {
    return [
      "Я бы не опирался на формулу «любой генератор с AVR подойдет».",
      "AVR сам по себе не гарантирует совместимость: он не закрывает вопрос по форме сигнала, по пусковым токам и по тому, как конкретная автоматика котла реагирует на питание от генератора.",
      "То есть смотреть здесь все равно нужно на связку параметров, а не на один ярлык AVR в карточке.",
    ].join("\n\n");
  }

  if (
    normalized.includes("avr") &&
    includesAny(normalized, ["reshaet", "reshaet vse", "lyuboy", "podoydet", "sam po sebe", "dostatochno", "zakryt vopros"])
  ) {
    return [
      "Нет, AVR сам по себе не решает все.",
      "Он помогает держать напряжение ровнее, но не отменяет вопроса по качеству формы сигнала, по пусковым токам и по совместимости с чувствительной автоматикой.",
      "То есть AVR — это плюс, но не универсальная гарантия, что любой генератор подойдет под котел или электронику.",
    ].join("\n\n");
  }

  if (
    includesAny(normalized, [
      "tolko invert",
      "nuzhen tolko invert",
      "obyazatelen invert",
      "kotel obyazatelno",
      "dlya kotla obyazatelno",
    ])
  ) {
    return [
      "Нет, для котла не всегда нужен именно инверторный генератор.",
      "Ключевой вопрос здесь не только в слове «инверторный», а в стабильности питания, качестве регулировки напряжения, запасе под пуск насосов и в требованиях самой автоматики котла.",
      "Если хотите, дальше скажу по-человечески, когда под котел достаточно хорошего обычного генератора, а когда инверторный действительно уместнее.",
    ].join("\n\n");
  }

  return null;
}

function buildGeneratorScenarioSummary(criteria: SearchCriteria): string | null {
  const application = criteria.applications.includes("rezerv")
    ? "для дома как резерв"
    : criteria.applications.includes("dom")
      ? "для дома / дачи"
      : criteria.applications.includes("garazh")
        ? "для гаража"
        : criteria.applications.includes("stroyka")
          ? "для стройки"
          : null;
  const loads = [...new Set(criteria.applianceSummary.map(shortLoadLabel).filter(Boolean))].slice(0, 4);
  const loadsText = loads.length ? joinHumanParts(loads) : null;

  if (application && loadsText) {
    return `${application}, где от генератора будут работать ${loadsText}`;
  }

  return application || (loadsText ? `под нагрузку ${loadsText}` : null);
}

function buildGeneratorFeatureHighlights(item: CatalogItem): string[] {
  const highlights: string[] = [];
  const starter = item.structuredAttributes.starterType;
  const warranty = extractWarrantyText(item);

  if (item.brand) {
    highlights.push(`производитель ${item.brand}`);
  }

  if (item.powerKw !== null) {
    highlights.push(`мощность около ${item.powerKw} кВт`);
  }

  if (starter) {
    highlights.push(`тип запуска ${starter}`);
  } else if (item.structuredAttributes.autostart === true) {
    highlights.push("в карточке указан автозапуск");
  }

  if (item.inverter) {
    highlights.push("инверторное исполнение");
  } else if (item.avr) {
    highlights.push("в карточке указано наличие AVR");
  }

  if (warranty) {
    highlights.push(`гарантия ${warranty}`);
  }

  return highlights.slice(0, 5);
}

function buildSelectedGeneratorConfirmationReply(
  message: string,
  category: ChatCategory,
  session: SessionData,
): string | null {
  if (category !== "generator" || !hasConcreteShortlistContext(session, category)) {
    return null;
  }

  const normalizedMessage = normalizeText(message);
  if (
    includesAny(normalizedMessage, [
      "sleduyushchiy shag",
      "ssylk",
      "pereyti k oformlen",
      "oformleniyu",
      "schet",
      "kak oformit",
    ])
  ) {
    return null;
  }

  const categoryState = session.categories[category];
  const selected = getFocusedCatalogItem(message, category, session);

  if (!categoryState || !selected) {
    return null;
  }

  const criteria = categoryState.criteria;
  const price = toPrettyPrice(selected.priceValue, selected.priceText);
  const scenarioSummary = buildGeneratorScenarioSummary(criteria);
  const featureHighlights = buildGeneratorFeatureHighlights(selected);
  const practicalBenefits: string[] = [];

  if (
    selected.powerKw !== null &&
    criteria.estimatedPeakKw !== null &&
    selected.powerKw >= criteria.estimatedPeakKw
  ) {
    practicalBenefits.push(`по мощности модель не выглядит впритык под пусковой пик около ${criteria.estimatedPeakKw} кВт`);
  } else if (
    selected.powerKw !== null &&
    criteria.estimatedRunningKw !== null &&
    selected.powerKw >= criteria.estimatedRunningKw
  ) {
    practicalBenefits.push(`по мощности модель держится в рабочем диапазоне под вашу нагрузку около ${criteria.estimatedRunningKw} кВт`);
  }

  if (selected.inverter) {
    practicalBenefits.push("инверторный формат удобнее для чувствительной электроники и бытовой техники");
  } else if (selected.avr) {
    practicalBenefits.push("AVR здесь идет как плюс по стабилизации, без лишнего ухода в более дорогой класс");
  }

  if (criteria.simultaneousLoadConfirmed === false) {
    practicalBenefits.push("можно не переплачивать за лишний запас, если реально планируете запускать нагрузку по очереди");
  } else if (selected.powerKw !== null && criteria.estimatedPeakKw !== null && selected.powerKw > criteria.estimatedPeakKw + 0.8) {
    practicalBenefits.push("есть запас по мощности, если позже захотите добавить еще одну-две нагрузки");
  }

  return [
    `Если брать ${selected.name}${price ? ` за ${price}` : ""}, это уже выглядит как предметный вариант под вашу задачу.`,
    scenarioSummary
      ? `По вашему сценарию ${scenarioSummary} эта модель смотрится уместно и без явного промаха по классу.`
      : "По текущему описанию задачи эта модель выглядит уместно и без явного промаха по классу.",
    featureHighlights.length ? `По самой модели: ${joinHumanParts(featureHighlights)}.` : null,
    practicalBenefits.length ? `Из практических плюсов здесь ${joinHumanParts(practicalBenefits)}.` : null,
    "Если все верно, следующим сообщением попрошу имя и номер телефона; если удобнее, можно будет открыть карточку модели и оставить заявку напрямую.",
    "Все верно, оставляем именно эту модель? Все подходит?",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function hasElectricStarter(item: CatalogItem): boolean {
  const starter = normalizeText(item.structuredAttributes.starterType || "");
  return includesAny(starter, ["elektro", "electric"]) || item.structuredAttributes.autostart === true;
}

function getGeneratorDecisionCandidates(session: SessionData): SearchCandidate[] {
  const state = session.categories.generator;
  if (!state) {
    return [];
  }

  const byId = new Map<string, SearchCandidate>();
  for (const candidate of [...state.currentShortlist, ...state.candidatePool]) {
    const existing = byId.get(candidate.item.id);
    if (!existing || candidate.score >= existing.score) {
      byId.set(candidate.item.id, candidate);
    }
  }

  return [...byId.values()].filter((candidate) => candidate.item.powerKw !== null);
}

function scoreGeneratorDecisionCandidate(
  candidate: SearchCandidate,
  criteria: SearchCriteria,
  mode: "balanced" | "cheapest" | "reserve",
): number {
  const item = candidate.item;
  const power = item.powerKw ?? 0;
  const price = item.priceValue ?? Number.MAX_SAFE_INTEGER / 4;
  const peak = criteria.estimatedPeakKw ?? criteria.minPowerKw ?? 0;
  const desired = criteria.recommendedPowerKw ?? criteria.targetPowerKw ?? peak;

  let score = candidate.score;

  if (peak > 0) {
    score += power >= peak * 1.05 ? 24 : -80;
  }

  if (desired > 0) {
    score -= Math.abs(power - desired) * 12;
  }

  if (mode === "balanced") {
    score -= price / 50000;

    if (power > desired + 2.4) {
      score -= 12;
    }

    if (criteria.needsQuiet === true && item.inverter) {
      score += 8;
    }

    if (criteria.needsAutostart === true && hasElectricStarter(item)) {
      score += 8;
    }
  }

  if (mode === "cheapest") {
    score -= price / 15000;
    score -= Math.max(0, power - desired - 1.2) * 8;
  }

  if (mode === "reserve") {
    score += power * 10;
    score -= price / 90000;

    if (criteria.needsAutostart === true && hasElectricStarter(item)) {
      score += 6;
    }
  }

  return score;
}

function pickGeneratorDecisionCandidate(
  session: SessionData,
  mode: "balanced" | "cheapest" | "reserve",
  excludeIds: string[] = [],
): SearchCandidate | null {
  const criteria = session.categories.generator?.criteria;
  const candidates = getGeneratorDecisionCandidates(session).filter((candidate) => !excludeIds.includes(candidate.item.id));

  if (!criteria || !candidates.length) {
    return null;
  }

  let best: SearchCandidate | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (const candidate of candidates) {
    const score = scoreGeneratorDecisionCandidate(candidate, criteria, mode);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }

  return best;
}

function getGeneratorDecisionSet(session: SessionData): {
  cheapest: SearchCandidate | null;
  balanced: SearchCandidate | null;
  reserve: SearchCandidate | null;
} {
  const cheapest = pickGeneratorDecisionCandidate(session, "cheapest");
  const balanced =
    pickGeneratorDecisionCandidate(session, "balanced", cheapest ? [cheapest.item.id] : []) ||
    pickGeneratorDecisionCandidate(session, "balanced");
  const reserve =
    pickGeneratorDecisionCandidate(
      session,
      "reserve",
      [cheapest?.item.id, balanced?.item.id].filter(Boolean) as string[],
    ) ||
    pickGeneratorDecisionCandidate(session, "reserve", balanced ? [balanced.item.id] : []) ||
    pickGeneratorDecisionCandidate(session, "reserve");

  return {
    cheapest,
    balanced,
    reserve,
  };
}

function buildGeneratorDecisionReason(
  candidate: SearchCandidate,
  criteria: SearchCriteria,
  mode: "balanced" | "cheapest" | "reserve",
): string {
  const item = candidate.item;
  const power = item.powerKw;
  const peak = criteria.estimatedPeakKw;
  const simultaneousLine =
    peak !== null && power !== null && power >= peak * 1.05
      ? "держит ваш сценарий без ощущения, что генератор взят впритык"
      : "проходит по задаче, но запас здесь уже ближе к нижней границе";

  if (mode === "cheapest") {
    return `${simultaneousLine}, поэтому это нижняя разумная планка по цене без откровенной ошибки.`;
  }

  if (mode === "reserve") {
    return `здесь больше спокойствия по одновременному старту насоса и холодильника и чуть проще жить с будущими добавочными нагрузками, но это уже шаг вверх по цене и массе.`;
  }

  return `это самый ровный баланс между ценой, запасом и реальной бытовой эксплуатацией именно под ваш дом, насос и холодильник.`;
}

function buildGeneratorThreeWayComparisonReply(
  message: string,
  category: ChatCategory,
  session: SessionData,
): string | null {
  if (category !== "generator" || !isGeneratorThreeWayComparisonFollowUp(message, category, session)) {
    return null;
  }

  const { cheapest, balanced, reserve } = getGeneratorDecisionSet(session);
  const criteria = session.categories.generator?.criteria;

  if (!criteria || !cheapest || !balanced) {
    return null;
  }

  const formatChoice = (label: string, candidate: SearchCandidate | null): string | null => {
    if (!candidate) {
      return null;
    }

    const price = toPrettyPrice(candidate.item.priceValue, candidate.item.priceText);
    return `${label} — ${candidate.item.name}${price ? ` за ${price}` : ""}: ${buildGeneratorDecisionReason(candidate, criteria, label.includes("дешев") ? "cheapest" : label.includes("запас") ? "reserve" : "balanced")}`;
  };

  return [
    "По вашей задаче разложил бы shortlist так, без общих слов:",
    formatChoice("Самый дешевый допустимый", cheapest),
    formatChoice("Оптимальный по балансу", balanced),
    reserve ? formatChoice("С запасом", reserve) : null,
    "Если хотите, следующим сообщением скажу уже прямо, какой из них я бы оставил первым для покупки.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildGeneratorTradeoffReply(
  message: string,
  category: ChatCategory,
  session: SessionData,
): string | null {
  if (category !== "generator" || !isGeneratorTradeoffFollowUp(message, category, session)) {
    return null;
  }

  const state = session.categories.generator;
  const selected = getFocusedCatalogItem(message, category, session);
  if (!state || !selected) {
    return null;
  }

  const price = toPrettyPrice(selected.priceValue, selected.priceText);
  const peak = state.criteria.estimatedPeakKw;
  const plus =
    selected.powerKw !== null && peak !== null && selected.powerKw >= peak * 1.05
      ? "не выглядит генератором впритык под ваш насос, холодильник и бытовой резерв"
      : "не раздувает класс и цену сильнее, чем требует ваш сценарий";
  const compromise = !hasElectricStarter(selected)
    ? "с ручным запуском и без лишнего комфорта по старту"
    : selected.inverter
      ? "заметно дороже простого бензинового варианта той же философии"
      : selected.weightKg !== null && selected.weightKg >= 90
        ? "тяжелее и грубее по бытовому ощущению, чем более компактные варианты"
        : "не самый деликатный вариант по шуму и общему комфорту";
  const annoyance = !hasElectricStarter(selected)
    ? "Если отключения будут зимой и в темноте, через полгода может начать раздражать именно ручной старт."
    : selected.inverter
      ? "Через полгода может раздражать не работа, а мысль, что за запас комфорта пришлось заметно доплатить."
      : "Через полгода чаще всего начинает раздражать либо шум, либо то, что модель ощущается более грубой, чем хотелось бы для дома.";

  return [
    `Если коротко по ${selected.name}${price ? ` за ${price}` : ""}:`,
    `Главный плюс — ${plus}.`,
    `Главный компромисс — ${compromise}.`,
    annoyance,
    "Если хотите, следующим сообщением скажу уже совсем прямо, взял бы я его себе первым или оставил бы вторым.",
  ].join("\n\n");
}

function buildGeneratorPersonalPickReply(
  message: string,
  category: ChatCategory,
  session: SessionData,
): string | null {
  if (category !== "generator" || !isGeneratorPersonalPickFollowUp(message, category, session)) {
    return null;
  }

  const { balanced, cheapest } = getGeneratorDecisionSet(session);
  const criteria = session.categories.generator?.criteria;

  if (!criteria || !balanced) {
    return null;
  }

  const balancedPrice = toPrettyPrice(balanced.item.priceValue, balanced.item.priceText);
  const cheapestPrice = cheapest ? toPrettyPrice(cheapest.item.priceValue, cheapest.item.priceText) : null;

  return [
    `Если бы подбирал себе под такой дом, первым оставил бы ${balanced.item.name}${balancedPrice ? ` за ${balancedPrice}` : ""}.`,
    `Логика простая: ${buildGeneratorDecisionReason(balanced, criteria, "balanced")}`,
    cheapest
      ? `Почему не самый дешевый вариант ${cheapest.item.name}${cheapestPrice ? ` за ${cheapestPrice}` : ""}: он нужен скорее как нижняя допустимая граница, а не как самый спокойный выбор на годы.`
      : "Почему не самый дешевый вариант: в резерве для дома мне важнее не только цена входа, а чтобы потом не ловить раздражение от выбора впритык.",
    "То есть здесь я бы переплачивал не за маркетинг, а за более спокойный бытовой резерв без лишней тяжести и без ощущения, что генератор на грани.",
    "Если логика совпадает, следующим сообщением дам ссылку и самый короткий путь к оформлению.",
  ].join("\n\n");
}

function buildGeneratorShortlistLogicReply(
  message: string,
  category: ChatCategory,
  session: SessionData,
): string | null {
  if (category !== "generator" || !isGeneratorShortlistLogicFollowUp(message, category, session)) {
    return null;
  }

  const state = session.categories.generator;
  const { balanced, reserve, cheapest } = getGeneratorDecisionSet(session);
  const first = balanced || cheapest;
  const second = reserve;
  const criteria = state?.criteria;

  if (!state || !criteria || !first) {
    return null;
  }

  const firstPrice = toPrettyPrice(first.item.priceValue, first.item.priceText);
  const secondPrice = second ? toPrettyPrice(second.item.priceValue, second.item.priceText) : null;

  return [
    "Показываю не первые попавшиеся карточки, а короткий shortlist после отсечения двух крайностей.",
    "Логика отсечения такая: снизу я убираю варианты, которые ближе к классу впритык и хуже переносят ваш сценарий с насосом и холодильником.",
    "Сверху убираю модели, потому что там уже начинается лишний вес, шум или переплата без понятной пользы именно для резервного дома.",
    `Поэтому в фокусе держу ${first.item.name}${firstPrice ? ` за ${firstPrice}` : ""}${second ? ` и ${second.item.name}${secondPrice ? ` за ${secondPrice}` : ""}` : ""}: это не весь каталог, а верхушка отфильтрованного пула под вашу задачу.`,
    "Если хотите, следующим сообщением уже разложу эти варианты по трем ролям: дешевый допустимый, оптимальный по балансу и с запасом.",
  ].join("\n\n");
}

function buildContextualThanksReply(category: ChatCategory, session: SessionData, message?: string): string | null {
  if (category === "general") {
    return null;
  }

  const categoryState = session.categories[category];
  const normalized = normalizeText(message || "");
  const selected =
    (categoryState?.selectedItemId ? findItemById(catalogStore, categoryState.selectedItemId) : null) ||
    (categoryState?.lastRecommendedIds?.[0] ? findItemById(catalogStore, categoryState.lastRecommendedIds[0]) : null) ||
    null;

  if (session.structured.stage === "closing_next_step" && selected) {
    if (categoryState?.leadPhone) {
      if (includesAny(normalized, ["do svyazi", "do svidan", "do vstrechi"])) {
        return `Понял, будем на связи. Контакт по ${selected.name} уже зафиксирован, менеджеру передаю и модель, и ваш сценарий.`;
      }

      return `Пожалуйста. Контакт уже зафиксировал по ${selected.name}: передаю менеджеру выбранную модель вместе с вашим сценарием, чтобы он связался с вами по сути.`;
    }

    return `Пожалуйста. Если решите оформить ${selected.name}, просто пришлите имя и номер телефона, и я передам менеджеру выбранную модель вместе с вашим сценарием.`;
  }

  if (category === "generator" && categoryState?.currentShortlist.length) {
    return "Пожалуйста. Когда будете готовы, напишите, какая модель понравилась больше и нужен ли запас по мощности, и я сузю выбор до 1-2 вариантов без лишней переписки.";
  }

  return null;
}

function isDealConfirmationReply(normalized: string): boolean {
  return (
    /^(da|ага|aga|ok|okay|yes)$/.test(normalized.trim()) ||
    includesAny(normalized, [
      "vse verno",
      "da vse verno",
      "da podhodit",
      "podhodit",
      "vse podhodit",
      "vse ustraivaet",
      "menya ustraivaet",
      "verno",
    ])
  );
}

function extractPhoneNumber(message: string): string | null {
  const digits = message.replace(/\D+/g, "");
  if (digits.length < 10 || digits.length > 15) {
    return null;
  }

  return digits;
}

function extractLeadName(message: string): string | null {
  const trimmed = message.trim();
  const explicitMatch = trimmed.match(/(?:menya zovut|imya)\s+([A-Za-zА-Яа-яЁё-]{2,})/i);
  const standaloneName = trimmed.match(/^[A-ZА-ЯЁ][A-Za-zА-Яа-яЁё-]{1,}$/);

  const candidate = explicitMatch?.[1]?.trim() || standaloneName?.[0]?.trim() || null;

  if (!candidate) {
    return null;
  }

  const normalized = normalizeText(candidate);
  if (
    includesAny(normalized, [
      "telefon",
      "nomer",
      "spasibo",
      "ponyal",
      "khorosho",
      "da",
      "net",
      "variant",
      "generator",
    ])
  ) {
    return null;
  }

  return candidate;
}

function buildLeadCaptureReply(message: string, category: ChatCategory, session: SessionData): string | null {
  if (category === "general") {
    return null;
  }

  const categoryState = session.categories[category];
  const selected = getFocusedCatalogItem(message, category, session);

  if (!categoryState || !selected || session.structured.stage !== "closing_next_step") {
    return null;
  }

  const nameFromMessage = extractLeadName(message);
  const phoneFromMessage = extractPhoneNumber(message);
  if (nameFromMessage) {
    categoryState.leadName = nameFromMessage;
  }
  if (phoneFromMessage) {
    categoryState.leadPhone = phoneFromMessage;
  }

  const leadName = categoryState.leadName;
  const leadPhone = categoryState.leadPhone;
  const normalized = normalizeText(message);
  const asksCardLink = includesAny(normalized, ["ssylk", "kartochk", "kartu tovara", "kartu товара", "url"]);
  const asksManagerContext = includesAny(normalized, ["menedzher", "peredast", "dozvon", "svyazh", "poluchit vse"]);
  const asksModelTransfer = includesAny(normalized, ["model tozhe", "model peredast", "i model"]);
  const asksChatResume = includesAny(normalized, [
    "mogu napisat syuda",
    "napisat syuda",
    "prosto napisat",
    "zanovo",
    "s nachala",
    "peresprash",
  ]);

  if (asksCardLink) {
    return leadPhone
      ? `Карточка выбранной модели: ${selected.url}\n\nКонтакт уже зафиксировал${leadName ? ` на имя ${leadName}` : ""}, передаю менеджеру и модель, и ваш сценарий без потери контекста.`
      : `Карточка выбранной модели: ${selected.url}\n\nЕсли все в силе, пришлите имя и номер телефона, и я передам менеджеру выбранную модель вместе с вашим сценарием.`;
  }

  if (asksChatResume && leadPhone) {
    if (includesAny(normalized, ["s nachala", "zanovo"])) {
      return [
        "Нет, заново весь диалог с нуля проходить не потребуется.",
        `Контекст по ${selected.name} и вашей задаче уже зафиксирован, поэтому я подхвачу его с текущего места.`,
        `Если понадобится, карточка товара остается здесь: ${selected.url}.`,
      ].join("\n\n");
    }

    return [
      "Да, конечно, можно писать прямо сюда.",
      `Контекст по ${selected.name} и вашей задаче уже зафиксирован, поэтому заново проходить весь диалог с нуля не нужно.`,
      `Если понадобится, карточка товара остается здесь: ${selected.url}.`,
    ].join("\n\n");
  }

  if (leadPhone) {
    return [
      `${leadName ? `${leadName}, ` : ""}спасибо, контакт ${leadPhone} зафиксировал.`,
      `Передаю менеджеру ${selected.name} и весь ваш сценарий, чтобы он связался с вами уже с полным контекстом без повторного круга вопросов.`,
      asksModelTransfer
        ? `Да, конкретно ${selected.name} тоже передам менеджеру вместе с вашим сценарием.`
        : asksManagerContext
          ? "Да, модель и описание потребности тоже передам менеджеру."
          : null,
      `Если понадобится, карточка товара вот здесь: ${selected.url}.`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (leadName) {
    return [
      `${leadName}, отлично, имя зафиксировал.`,
      "Осталось прислать номер телефона, и я передам менеджеру выбранную модель вместе с вашим сценарием.",
      asksManagerContext ? "Да, модель и описание потребности тоже передам менеджеру." : null,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (asksManagerContext) {
    return [
      `Да, по ${selected.name} передам менеджеру и выбранную модель, и ваш сценарий использования, чтобы не пришлось начинать все сначала.`,
      "Если все в силе, пришлите, пожалуйста, имя и номер телефона одним сообщением.",
    ].join("\n\n");
  }

  return null;
}

function buildGeneratorIdleShortlistReply(session: SessionData): string | null {
  const categoryState = session.categories.generator;

  if (!categoryState?.currentShortlist.length) {
    return null;
  }

  const shortlist = categoryState.currentShortlist.slice(0, 4).map((candidate) => candidate.item);
  const scenarioSummary = buildGeneratorScenarioSummary(categoryState.criteria);
  const pivotPower =
    categoryState.criteria.recommendedPowerKw ??
    categoryState.criteria.estimatedPeakKw ??
    categoryState.criteria.targetPowerKw ??
    shortlist[0]?.powerKw ??
    null;
  const economy = shortlist
    .filter((item) => pivotPower === null || item.powerKw === null || item.powerKw <= pivotPower + 0.4)
    .slice(0, 2);
  const reserve = shortlist.filter((item) => !economy.some((entry) => entry.id === item.id)).slice(0, 2);
  const formatItem = (item: CatalogItem): string => `${item.name}${toPrettyPrice(item.priceValue, item.priceText) ? ` (${toPrettyPrice(item.priceValue, item.priceText)})` : ""}`;

  if (economy.length && reserve.length) {
    return [
      scenarioSummary
        ? `Чтобы не оставлять вас с длинным shortlist, коротко сузил его под сценарий ${scenarioSummary}.`
        : "Чтобы не оставлять вас с длинным shortlist, коротко сузил его по смыслу.",
      `${joinHumanParts(economy.map(formatItem))} я бы держал в первой группе, если хотите решить задачу без лишней переплаты и без большого запаса.`,
      `${joinHumanParts(reserve.map(formatItem))} уже логичнее смотреть, если хотите более спокойный запас по мощности и возможность потом подключить что-то еще.`,
      "Что вам ближе: вариант без лишней переплаты или все-таки запас на будущее? И какая модель из этих вам визуально понравилась больше?",
    ].join("\n\n");
  }

  return [
    scenarioSummary
      ? `По вашему сценарию ${scenarioSummary} я бы сейчас не оставлял все модели равными по шансу.`
      : "Я бы сейчас не оставлял все модели равными по шансу.",
    `${joinHumanParts(shortlist.slice(0, 2).map(formatItem))} смотрятся базовыми кандидатами под текущую задачу.`,
    "Какая из них вам ближе, и нужен ли вам запас по мощности на будущее?",
  ].join("\n\n");
}

function buildIdleFollowUpReply(category: ChatCategory, session: SessionData): string | null {
  if (category === "general") {
    return null;
  }

  const categoryState = session.categories[category];
  if (!categoryState) {
    return null;
  }

  if (categoryState.pendingQuestionText) {
    return categoryState.pendingQuestionText;
  }

  if (session.structured.stage === "closing_next_step") {
    const selected =
      (categoryState.selectedItemId ? findItemById(catalogStore, categoryState.selectedItemId) : null) ||
      (categoryState.lastRecommendedIds[0] ? findItemById(catalogStore, categoryState.lastRecommendedIds[0]) : null);

    if (!selected) {
      return null;
    }

    return categoryState.pendingQuestionKey === "deal_confirmation"
      ? `Если по ${selected.name} все верно, напишите просто «да», и я сразу попрошу имя и номер телефона для передачи менеджеру.`
      : `Если решите оформить ${selected.name}, пришлите имя и номер телефона, и я передам менеджеру выбранную модель вместе с вашей задачей.`;
  }

  if (category === "generator" && categoryState.currentShortlist.length) {
    return buildGeneratorIdleShortlistReply(session);
  }

  return null;
}

function overrideIntentFromRawMessage(
  message: string,
  currentIntent: ChatIntent,
  detectedCategory: ChatCategory,
  stickyCategory: ChatCategory,
  session: SessionData,
): ChatIntent {
  const normalized = normalizeText(message);
  const selectionCategory = stickyCategory !== "general" ? stickyCategory : detectedCategory;
  const hasSelectionContext = hasConcreteShortlistContext(session, selectionCategory);
  const hasClosingContext = selectionCategory !== "general" && session.structured.stage === "closing_next_step";
  const hasPendingQuestion = Boolean(session.categories[selectionCategory]?.pendingQuestionKey);
  const pendingQuestionKey = session.categories[selectionCategory]?.pendingQuestionKey || null;
  const softSelectionCue =
    hasSelectionContext &&
    includesAny(normalized, [
      "nravitsya",
      "rassmatrivayu",
      "sklonyayus",
      "ostavlyaem",
      "ostavim ego",
      "ostavim etot",
      "ostavlyaem ego",
      "ostavlyaem etot",
      "podhodit etot",
    ]) &&
    includesAny(normalized, ["perv", "vtor", "etot", "ego", "variant"]);
  const contactDetailCue =
    hasClosingContext &&
    (extractPhoneNumber(message) !== null ||
      extractLeadName(message) !== null ||
      includesAny(normalized, [
        "menedzher",
        "peredast",
        "dozvon",
        "ssylk",
        "kartochk",
        "poluchit vse",
        "mogu napisat syuda",
        "napisat syuda",
        "prosto napisat",
        "zanovo",
        "s nachala",
        "peresprash",
      ]));
  const closingAffirmationCue =
    hasClosingContext &&
    !includesAny(normalized, ["spasibo", "blagodar"]) &&
    (isDealConfirmationReply(normalized) ||
      (session.categories[selectionCategory]?.leadPhone !== null &&
        includesAny(normalized, ["otlichno", "khorosho", "ponyal", "ponyatno"])));
  const asksWhyTheseCurrentOptions =
    includesAny(normalized, [
      "pochemu imenno eti 2",
      "pochemu eti 2",
      "pochemu imenno eti dva",
      "pochemu eti dva",
      "pochemu eti varianty",
      "pochemu imenno eti varianty",
      "pochemu ostavili eti 2",
      "pochemu ostavil eti 2",
    ]) ||
    (includesAny(normalized, ["pochemu", "imenno", "eti"]) && /(?:2|dva)/.test(normalized));
  const asksForPersonalPick =
    includesAny(normalized, [
      "kakoy iz nih",
      "kakoy iz etih",
      "chto iz nih",
      "vy by vzyali",
      "vy by vybrali",
      "vzyali sebe",
      "vybrali sebe",
      "ostavili by pervym",
      "kakoy sebe",
    ]) ||
    (includesAny(normalized, ["iz nih", "iz etih"]) && includesAny(normalized, ["luchshe", "vzyali", "vybrali"]));
  const asksGeneratorFormatComparison =
    stickyCategory === "generator" &&
    includesAny(normalized, ["benzin", "invertor"]) &&
    (normalized.includes(" vs ") || includesAny(normalized, [" ili ", "raznic", "otlicha", "chto takoe"]));
  const asksGeneratorFuelConsultation =
    selectionCategory === "generator" &&
    includesAny(normalized, ["benzin", "dizel", "diesel", "gaz"]) &&
    includesAny(normalized, ["smysl", "stoit", "normalno", "ili", "pereplach"]);
  const asksAboutCurrentVariantCount =
    (includesAny(normalized, ["vsego", "tolko", "pochemu", "ostalos"]) &&
      /(?:\d+|odin|dva|tri)\s+variant/.test(normalized)) ||
    includesAny(normalized, [
      "odin tolko",
      "tolko odin",
      "vsego odin",
      "odin variant",
      "tolko odin variant",
      "vsego 2 variant",
      "tolko 2 variant",
      "vsego dva variant",
      "tolko dva variant",
      "vsego 3 variant",
      "tolko 3 variant",
      "vsego tri variant",
      "tolko tri variant",
    ]);
  const asksToExplainCurrentChoice = hasSelectionContext && isExplainCurrentChoiceFollowUp(normalized);
  const asksToCompareCurrentOptions =
    hasSelectionContext &&
    includesAny(normalized, ["v chem raznica", "chem otlicha", "sravni", "raznica mezhdu"]);
  const asksToRebuildCurrentShortlist =
    hasSelectionContext &&
    includesAny(normalized, ["peresober", "peresobir", "zanovo", "eshche raz", "novyy"]) &&
    includesAny(normalized, ["shortlist", "variant", "spisok"]);
  const asksToLeaveBestTwo =
    hasSelectionContext &&
    (includesAny(normalized, ["ostavte 2", "ostav 2", "ostavte dva", "ostav dva"]) ||
      (/(?:2|dva)/.test(normalized) && includesAny(normalized, ["samyh razumn", "luchsh", "optimaln"])));
  const asksForOptimalPickNow =
    hasSelectionContext &&
    includesAny(normalized, [
      "kakoy teper optimaln",
      "teper optimalnyy",
      "optimalnyy variant",
      "teper luchshe",
      "kakoy optimalnyy",
      "optimalnyy seychas",
      "kakoy seychas optimalnyy",
    ]);
  const explicitModelChoice =
    selectionCategory !== "general" && isExplicitModelChoiceFollowUp(message, selectionCategory, session);
  const asksAboutNonSimultaneousLoad =
    selectionCategory === "generator" && isGeneratorNonSimultaneousFollowUp(message, selectionCategory, session);
  const asksAboutRareGeneratorLoad =
    selectionCategory === "generator" && isGeneratorRareStartingLoadFollowUp(message, selectionCategory, session);
  const asksGeneratorAvrMyth =
    selectionCategory === "generator" && isGeneratorAvrMythFollowUp(message, selectionCategory, session);
  const asksGeneratorCompatibilityTrust =
    selectionCategory === "generator" && isGeneratorCompatibilityTrustFollowUp(message, selectionCategory, session);
  const asksGeneratorPowerObjection =
    selectionCategory === "generator" && isGeneratorPowerSizingObjection(message, selectionCategory, session);
  const asksGeneratorPowerDirection =
    selectionCategory === "generator" && isGeneratorPowerDirectionFollowUp(message, selectionCategory, session);
  const asksGeneratorComfortPreference =
    selectionCategory === "generator" &&
    includesAny(normalized, ["shum", "sosedi", "ruchn", "elektrostarter", "elektrostart"]) &&
    !includesAny(normalized, ["pokazhi", "variant", "sravni"]);
  const asksGeneratorReserveUpgrade =
    selectionCategory === "generator" &&
    includesAny(normalized, [
      "gotov podnyatsya po byudzhetu",
      "gotov podnyat byudzhet",
      "gotov doplatit",
      "mogu doplatit",
      "mogu podnyat byudzhet",
      "esli eto realno dast spokoystvie",
      "esli eto dast spokoystvie",
      "esli eto dast zapas",
      "spokoystvie i zapas",
      "bolee nadezhnyy variant",
      "vazhnee nadezhnost",
    ]);
  const asksGeneratorThreeWayComparison =
    selectionCategory === "generator" && isGeneratorThreeWayComparisonFollowUp(message, selectionCategory, session);
  const asksGeneratorTradeoff =
    selectionCategory === "generator" && isGeneratorTradeoffFollowUp(message, selectionCategory, session);
  const asksGeneratorPersonalTrustPick =
    selectionCategory === "generator" && isGeneratorPersonalPickFollowUp(message, selectionCategory, session);
  const asksNextDealStep =
    hasSelectionContext &&
    includesAny(normalized, [
      "sleduyushchiy shag",
      "ssylk",
      "pereyti k oformlen",
      "oformleniyu",
      "oformit",
      "schet",
      "oformlyaem",
      "ostavlyaem optimalnyy variant",
      "ostavlyaem variant",
    ]);

  if (
    stickyCategory !== "general" &&
    (
      includesAny(normalized, [
        "gotov kupit",
        "hochu zakazat",
        "oformlyaem",
        "mozhno oformlyat",
        "schet",
        "zayavk",
        "menedzher",
        "ostavlyaem",
      ]) ||
      (normalized.includes("ya gotov") && includesAny(normalized, ["kupit", "zakazat", "oform"])) ||
      (hasSelectionContext &&
        includesAny(normalized, ["mne podhodit", "beru", "menya ustraivaet", "vse ustraivaet"])) ||
      softSelectionCue ||
      contactDetailCue ||
      closingAffirmationCue ||
      asksNextDealStep
    )
  ) {
    return "contact_request";
  }

  if (explicitModelChoice) {
    return "contact_request";
  }

  if (hasClosingContext && includesAny(normalized, ["do svyazi", "do svidan", "vsego dobrogo"])) {
    return "thanks";
  }

  if (
    stickyCategory !== "general" &&
    includesAny(normalized, ["perv", "vtor", "tret"]) &&
    includesAny(normalized, ["chem", "sravni", "raznic", "luchshe"])
  ) {
    return "comparison";
  }

  if (asksToCompareCurrentOptions) {
    return "comparison";
  }

  if (asksToLeaveBestTwo || asksForOptimalPickNow) {
    return "comparison";
  }

  if (asksToRebuildCurrentShortlist) {
    return "refine_search";
  }

  if (asksGeneratorFormatComparison) {
    return "comparison";
  }

  if (asksGeneratorFuelConsultation) {
    return "consultation";
  }

  if (stickyCategory !== "general" && asksForPersonalPick) {
    return "comparison";
  }

  if (asksToExplainCurrentChoice) {
    return "consultation";
  }

  if (stickyCategory !== "general" && asksWhyTheseCurrentOptions) {
    return "consultation";
  }

  if (stickyCategory !== "general" && asksAboutCurrentVariantCount) {
    return "consultation";
  }

  if (asksAboutNonSimultaneousLoad) {
    return selectionCategory === "generator" && hasConcreteShortlistContext(session, selectionCategory)
      ? "refine_search"
      : "consultation";
  }

  if (asksAboutRareGeneratorLoad) {
    return "consultation";
  }

  if (asksGeneratorAvrMyth) {
    return "consultation";
  }

  if (asksGeneratorCompatibilityTrust) {
    return "consultation";
  }

  if (asksGeneratorPowerObjection) {
    return "consultation";
  }

  if (asksGeneratorPowerDirection) {
    return "consultation";
  }

  if (asksGeneratorComfortPreference) {
    return hasConcreteShortlistContext(session, selectionCategory) ? "refine_search" : "consultation";
  }

  if (asksGeneratorReserveUpgrade) {
    return hasConcreteShortlistContext(session, selectionCategory) ? "refine_search" : "consultation";
  }

  if (asksGeneratorThreeWayComparison) {
    return "comparison";
  }

  if (asksGeneratorTradeoff) {
    return "consultation";
  }

  if (asksGeneratorPersonalTrustPick) {
    return "comparison";
  }

  if (pendingQuestionKey === "deal_confirmation" && stickyCategory !== "general") {
    if (isDealConfirmationReply(normalized)) {
      return "contact_request";
    }

    if (isNegativeReply(normalized)) {
      return "consultation";
    }
  }

  if (
    hasPendingQuestion &&
    stickyCategory !== "general" &&
    (isAffirmativeReply(normalized) || isNegativeReply(normalized))
  ) {
    return "consultation";
  }

  if (hasPendingQuestion && stickyCategory === "generator" && isUnknownGeneratorLoadReply(message)) {
    return "consultation";
  }

  if (currentIntent !== "product_search") {
    return currentIntent;
  }

  const hasQuestionCue =
    message.includes("?") ||
    includesAny(normalized, [
      "skolko",
      "podskazhite",
      "kak",
      "kakoy",
      "kakaya",
      "kakie",
      "kakoe",
      "v chem",
      "otlicha",
      "raznica",
    ]);
  const hasModelLikeToken = tokenize(normalized).some((token) => /[a-z]+\d+|\d+[a-z]+/.test(token));
  const hasConsultationPattern = includesAny(normalized, [
    "otlicha",
    "raznic",
    "kak vybrat",
    "kakoy luchshe",
    "kakaya luchshe",
    "kakie luchshe",
    "podoydet li",
    "mozhno li",
    "zachem",
    "pochemu",
  ]);
  const hasTechSpecQuestion = includesAny(normalized, [
    "rashod",
    "potrebl",
    "moshchnost",
    "ves",
    "vesit",
    "diametr",
    "glubin",
    "shirina",
    "vysota",
    "dlina",
    "obem",
    "bak",
    "oborot",
    "proizvoditelnost",
    "skorost",
    "davlen",
    "tok",
    "napryazhen",
    "chastot",
    "resurs",
    "na skolko hvataet",
    "v chas",
    "kakoe maslo",
    "skolko masla",
    "kakoy disk",
    "kakoy benzin",
  ]);

  if (hasConsultationPattern) {
    return "consultation";
  }

  if (
    hasQuestionCue &&
    hasTechSpecQuestion &&
    (detectedCategory !== "general" || stickyCategory !== "general" || hasModelLikeToken)
  ) {
    return "consultation";
  }

  if (
    stickyCategory === "generator" &&
    hasQuestionCue &&
    includesAny(normalized, ["potrebl", "skolko vat", "skolko vt", "vatt", "vt", "kvt", "lampoch"])
  ) {
    return "consultation";
  }

  if (
    stickyCategory !== "general" &&
    includesAny(normalized, [
      "odin tolko",
      "tolko odin",
      "vsego odin",
      "odin variant",
      "tolko odin variant",
      "odin tolko variant",
      "vsego 2 variant",
      "tolko 2 variant",
      "vsego dva variant",
      "tolko dva variant",
      "vsego 3 variant",
      "tolko 3 variant",
      "vsego tri variant",
      "tolko tri variant",
    ])
  ) {
    return "consultation";
  }

  return currentIntent;
}

export function createSessionData(): SessionData {
  return {
    history: [],
    stickyCategory: "general",
    categories: {},
    seenItemIds: [],
    turn: 0,
    lastIdleFollowUpTurn: null,
    lastUserActivityAt: null,
    structured: createEmptyStructuredConversationState(),
  };
}

function buildComparisonOfRecommendedItemsReply(category: ChatCategory, session: SessionData): string | null {
  const ids = session.categories[category]?.lastRecommendedIds || [];
  const first = ids[0] ? findItemById(catalogStore, ids[0]) : null;
  const second = ids[1] ? findItemById(catalogStore, ids[1]) : null;

  if (!first || !second) {
    return null;
  }

  const firstPrice = toPrettyPrice(first.priceValue, first.priceText);
  const secondPrice = toPrettyPrice(second.priceValue, second.priceText);
  const firstPower = first.powerKw !== null ? `${first.powerKw} кВт` : null;
  const secondPower = second.powerKw !== null ? `${second.powerKw} кВт` : null;

  const differences: string[] = [];

  if (firstPrice && secondPrice && firstPrice !== secondPrice) {
    const cheaper = (first.priceValue ?? Number.MAX_SAFE_INTEGER) <= (second.priceValue ?? Number.MAX_SAFE_INTEGER) ? first.name : second.name;
    differences.push(`по цене доступнее сейчас ${cheaper}`);
  }

  if (firstPower && secondPower && firstPower !== secondPower) {
    const morePower = (first.powerKw ?? 0) >= (second.powerKw ?? 0) ? first.name : second.name;
    differences.push(`по запасу мощности выше ${morePower}`);
  }

  if (first.inverter !== second.inverter) {
    differences.push(`инверторный формат есть у ${first.inverter ? first.name : second.name}`);
  }

  const preferred =
    category === "generator"
      ? pickPreferredRecommendedItem(category, session) || first
      : (first.priceValue ?? Number.MAX_SAFE_INTEGER) <= (second.priceValue ?? Number.MAX_SAFE_INTEGER)
        ? first
        : second;

  return [
    `Если сравнивать первые два варианта, это ${first.name} и ${second.name}.`,
    differences.length
      ? `По сути разница такая: ${differences.join(", ")}.`
      : "По базе это близкие варианты, но они отличаются по цене, запасу и формату исполнения.",
    `Под текущую задачу я бы в первую очередь оставил ${preferred.name}: он выглядит более точным попаданием под ваш сценарий без лишнего компромисса.`,
    "Если хотите, следующим сообщением коротко скажу, почему выбрал бы именно его для покупки.",
  ].join("\n\n");
}
function pickPreferredRecommendedItem(category: ChatCategory, session: SessionData): CatalogItem | null {
  const ids = session.categories[category]?.lastRecommendedIds || [];
  const first = ids[0] ? findItemById(catalogStore, ids[0]) : null;
  const second = ids[1] ? findItemById(catalogStore, ids[1]) : null;

  if (!first) {
    return null;
  }

  if (!second) {
    return first;
  }

  if (category === "generator") {
    return pickGeneratorDecisionCandidate(session, "balanced")?.item || first;
  }

  return (first.priceValue ?? Number.MAX_SAFE_INTEGER) <= (second.priceValue ?? Number.MAX_SAFE_INTEGER)
    ? first
    : second;
}

function buildContactRequestReply(message: string, category: ChatCategory, session: SessionData): string | null {
  const selected = getFocusedCatalogItem(message, category, session);

  if (!selected) {
    return null;
  }

  const categoryState = session.categories[category];
  const price = toPrettyPrice(selected.priceValue, selected.priceText);
  const scenarioSummary =
    category === "generator" && categoryState ? buildGeneratorScenarioSummary(categoryState.criteria) : null;

  return [
    `Отлично, фиксирую ${selected.name}${price ? ` за ${price}` : ""}.`,
    "Пришлите, пожалуйста, имя и номер телефона одним сообщением.",
    scenarioSummary
      ? `Я передам менеджеру выбранную модель и ваш сценарий ${scenarioSummary}, чтобы он связался с вами уже с полным контекстом без повторного допроса.`
      : "Я передам менеджеру выбранную модель и ваш контекст из диалога, чтобы он связался с вами уже по сути.",
    `Если удобнее, можно и сразу открыть карточку товара: ${selected.url} и оставить заявку на сайте.`,
  ].join("\n\n");
}
function shouldAskGeneratorPriority(result: SearchResult, category: ChatCategory, session: SessionData): boolean {
  if (category !== "generator") return false;
  if (result.status !== "recommend") return false;
  if ((result.items?.length || 0) < 3) return false;

  const categoryState = session.categories[category];
  if (!categoryState) return false;

  const criteria = categoryState.criteria;
  if (!criteria.applications.includes("rezerv")) return false;

  if (categoryState.askedFieldKeys.includes("generator_priority")) return false;

  if (
    criteria.preferBudget === true ||
    criteria.preferPremium === true ||
    criteria.needsQuiet === true ||
    criteria.needsUsbOutput === true ||
    criteria.needsInverter === true ||
    criteria.needsAvr === true
  ) {
    return false;
  }

  return true;
}

export function createChatService(client: OpenAI | null) {
  return {
    async handleIdleFollowUp({
      session,
      isUserTyping = false,
      minIdleMs = 0,
    }: {
      session: SessionData;
      isUserTyping?: boolean;
      minIdleMs?: number;
    }): Promise<ChatTurnResult | null> {
      if (isUserTyping) {
        session.lastUserActivityAt = Date.now();
        return null;
      }

      if (minIdleMs > 0) {
        const lastAssistantMessage = [...session.history].reverse().find((entry) => entry.role === "assistant") || null;
        const lastActivityAt = Math.max(lastAssistantMessage?.createdAt || 0, session.lastUserActivityAt || 0);

        if (!lastAssistantMessage || Date.now() - lastActivityAt < minIdleMs) {
          return null;
        }
      }

      if (session.lastIdleFollowUpTurn === session.turn) {
        return null;
      }

      const category = session.stickyCategory;
      const reply = buildIdleFollowUpReply(category, session);

      if (!reply) {
        return null;
      }

      session.lastIdleFollowUpTurn = session.turn;
      session.history.push({
        role: "assistant",
        content: reply,
        createdAt: Date.now(),
      });
      trimHistory(session);

      return {
        reply,
        category,
        intent: session.structured.stage === "closing_next_step" ? "contact_request" : "consultation",
        products: [],
      };
    },
    async handleMessage({ message, session }: HandleMessageInput): Promise<ChatTurnResult> {
      session.turn += 1;
      session.lastIdleFollowUpTurn = null;
      session.lastUserActivityAt = Date.now();

      const analysis = analyzeMessage(message, session, catalogStore);
      let intent = overrideIntentFromRawMessage(
        message,
        analysis.intent,
        analysis.category,
        session.stickyCategory,
        session,
      );
      let category = analysis.category;
      const explicitItem = resolveReferencedCatalogItem(message, "general", session, catalogStore);
      if (explicitItem?.chatCategory) {
        category = explicitItem.chatCategory;
      }

      if (shouldPreferStickyCategory(message, analysis.category, session)) {
        category = session.stickyCategory;
      } else if (analysis.category === "general" && session.stickyCategory !== "general") {
        category = session.stickyCategory;
      }
      let criteriaPatch =
        category !== analysis.category
          ? extractCriteriaForCategory(message, category, catalogStore)
          : analysis.criteriaPatch;

      if (analysis.topicScope === "offtopic") {
        const emptyResult: SearchResult = {
          category: "general",
          status: "no_match",
          items: [],
          closestItems: [],
          askedFieldKey: null,
          nextQuestion: null,
          criteriaSummary: [],
          noMatchReason: null,
        };

        const reply = await buildAssistantReply(
          {
            category: "general",
            intent,
            topicScope: analysis.topicScope,
            query: message,
            criteria: getCategoryState(session, "general").criteria,
            result: emptyResult,
            session,
            previousAsked: false,
          },
          client,
        );

        session.history.push(
          {
            role: "user",
            content: message,
            createdAt: Date.now(),
          },
          {
            role: "assistant",
            content: reply,
            createdAt: Date.now(),
          },
        );

        trimHistory(session);

        return {
          reply,
          category: "general",
          intent,
        };
      }

      if (category !== "general") {
        session.stickyCategory = category;
      }

      const categoryState = getCategoryState(session, category);
      if (intent === "contact_request" && !hasConcreteShortlistContext(session, category)) {
        intent = "product_search";
      }

      const explicitCatalogReference =
        category !== "general" ? resolveReferencedCatalogItem(message, category, session, catalogStore) : null;
      const applianceModelReply =
        !explicitCatalogReference && isApplianceModelReply(message, category, categoryState.criteria, session);
      if (
        category === "generator" &&
        categoryState.criteria.applianceSummary.some((entry) => normalizeText(entry).includes("nasos")) &&
        categoryState.criteria.pumpDetailsConfirmed === null &&
        isUnknownPumpReply(message)
      ) {
        criteriaPatch.pumpDetailsConfirmed = false;
      }

      if (applianceModelReply) {
        criteriaPatch.brands = [];
        criteriaPatch.mentionedModels = [];
      }

      criteriaPatch = {
        ...criteriaPatch,
        ...derivePendingCriteriaPatch(message, category, categoryState),
      };
      criteriaPatch = applyGeneratorFollowUpCriteriaPatch(message, category, session, criteriaPatch);

      categoryState.criteria = mergeCriteria(categoryState.criteria, criteriaPatch);
      if (category === "generator") {
        categoryState.criteria = refreshGeneratorAggregateCriteria(categoryState.criteria);
      }

      const applianceKnowledgePatch = explicitCatalogReference
        ? null
        : await resolveApplianceKnowledgePatch({
            message,
            category,
            criteria: categoryState.criteria,
            session,
            client,
          });

      if (applianceKnowledgePatch) {
        categoryState.criteria = mergeCriteria(categoryState.criteria, applianceKnowledgePatch);
        if (category === "generator") {
          categoryState.criteria = refreshGeneratorAggregateCriteria(categoryState.criteria);
        }
      }

      const imageReply = await resolveImageReply({
        message,
        category,
        criteria: categoryState.criteria,
        session,
        store: catalogStore,
      });

      if (imageReply) {
        categoryState.lastRecommendedIds = imageReply.itemIds;
        categoryState.selectedItemId = imageReply.itemIds[0] || null;
        clearPendingQuestionState(categoryState);
        session.seenItemIds.push(...imageReply.itemIds);
        updateStructuredState(
          session,
          message,
          category,
          "product_search",
          categoryState.criteria,
          analysis.topicScope,
        );

        session.history.push(
          {
            role: "user",
            content: message,
            createdAt: Date.now(),
          },
          {
            role: "assistant",
            content: imageReply.reply,
            createdAt: Date.now(),
          },
        );

        trimHistory(session);

        return {
          reply: imageReply.reply,
          category,
          intent: "show_image",
          images: imageReply.images,
        };
      }

      const directFact =
        intent === "contact_request"
          ? null
          : await resolveCatalogFactReply({
              message,
              category,
              session,
              store: catalogStore,
              client,
            });

      if (directFact) {
        const reminder = buildPendingQuestionReminder(category, categoryState);
        const activePendingFacts = categoryState.pendingQuestionKey
          ? derivePendingQuestionFacts(category, categoryState.criteria, categoryState.pendingQuestionKey)
          : categoryState.pendingQuestionFacts;
        const pendingQuestion =
          activePendingFacts.length > 0 &&
          categoryState.pendingQuestionText &&
          !normalizeText(directFact.reply).includes(normalizeText(categoryState.pendingQuestionText))
            ? categoryState.pendingQuestionText
            : null;
        const factNextStep =
          category === "generator" && hasConcreteShortlistContext(session, category) && !pendingQuestion
            ? "Если хотите, следующим сообщением коротко сравню текущие варианты или скажу, какой из них я бы оставил первым."
            : null;
        const directFactReply = [directFact.reply, reminder, pendingQuestion, factNextStep].filter(Boolean).join("\n\n");
        updateStructuredState(
          session,
          message,
          category,
          "consultation",
          categoryState.criteria,
          analysis.topicScope,
        );

        const categoryStateForItem = getCategoryState(session, category);
        categoryStateForItem.selectedItemId = directFact.itemId;

        session.history.push(
          {
            role: "user",
            content: message,
            createdAt: Date.now(),
          },
          {
            role: "assistant",
            content: directFactReply,
            createdAt: Date.now(),
          },
        );

        trimHistory(session);

        return {
          reply: directFactReply,
          category,
          intent: "consultation",
        };
      }

      const generatorMythReply =
        intent === "consultation" ? buildGeneratorMythConsultationReply(message, category) : null;

      if (generatorMythReply) {
        const previousStage = session.structured.stage;
        const hadShortlistContext = hasConcreteShortlistContext(session, category);
        const reminder = buildPendingQuestionReminder(category, categoryState);
        const pendingQuestion =
          categoryState.pendingQuestionText &&
          !normalizeText(generatorMythReply).includes(normalizeText(categoryState.pendingQuestionText))
            ? categoryState.pendingQuestionText
            : null;
        const mythNextStep =
          !reminder && !pendingQuestion && hasConcreteShortlistContext(session, category)
            ? "Если хотите, следующим сообщением коротко сравню первые варианты и скажу, какой из них я бы оставил первым."
            : null;
        const finalMythReply = [generatorMythReply, reminder, pendingQuestion, mythNextStep].filter(Boolean).join("\n\n");

        updateStructuredState(
          session,
          message,
          category,
          "consultation",
          categoryState.criteria,
          analysis.topicScope,
        );

        if (
          hadShortlistContext ||
          previousStage === "recommendation" ||
          previousStage === "objection_handling" ||
          previousStage === "closing_next_step"
        ) {
          session.structured.stage = "objection_handling";
          session.structured.nextBestAction = "answer_with_context";
        }

        session.history.push(
          {
            role: "user",
            content: message,
            createdAt: Date.now(),
          },
          {
            role: "assistant",
            content: finalMythReply,
            createdAt: Date.now(),
          },
        );

        trimHistory(session);

        return {
          reply: finalMythReply,
          category,
          intent: "consultation",
        };
      }

      const focusedWarrantyReply = directFact ? null : buildFocusedGeneratorWarrantyReply(message, category, session);

      if (focusedWarrantyReply) {
        const focusedItem = getFocusedCatalogItem(message, category, session);
        categoryState.selectedItemId = focusedItem?.id || categoryState.selectedItemId;
        updateStructuredState(
          session,
          message,
          category,
          session.structured.stage === "closing_next_step" ? "contact_request" : "consultation",
          categoryState.criteria,
          analysis.topicScope,
        );

        session.history.push(
          {
            role: "user",
            content: message,
            createdAt: Date.now(),
          },
          {
            role: "assistant",
            content: focusedWarrantyReply,
            createdAt: Date.now(),
          },
        );

        trimHistory(session);

        return {
          reply: focusedWarrantyReply,
          category,
          intent: "consultation",
        };
      }

      if (intent === "thanks") {
        const thanksReply =
          buildContextualThanksReply(category, session, message) ||
          "Пожалуйста. Если захотите продолжить, напишите, и я подхвачу диалог с текущего места без повторного круга вопросов.";

        updateStructuredState(
          session,
          message,
          category,
          session.structured.stage === "closing_next_step" ? "contact_request" : "thanks",
          categoryState.criteria,
          analysis.topicScope,
        );
        session.history.push(
          {
            role: "user",
            content: message,
            createdAt: Date.now(),
          },
          {
            role: "assistant",
            content: thanksReply,
            createdAt: Date.now(),
          },
        );

        trimHistory(session);

        return {
          reply: thanksReply,
          category,
          intent: "thanks",
          products: [],
        };
      }

      if (intent === "consultation") {
        const staggeredLoadReply = buildGeneratorStaggeredLoadReply(message, category, session);

        if (
          staggeredLoadReply &&
          (isGeneratorNonSimultaneousFollowUp(message, category, session) ||
            isGeneratorRareStartingLoadFollowUp(message, category, session))
        ) {
          updateStructuredState(
            session,
            message,
            category,
            "consultation",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: staggeredLoadReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: staggeredLoadReply,
            category,
            intent: "consultation",
          };
        }

        const pendingFollowUpReply = buildPendingQuestionFollowUpReply(message, category, categoryState);

        if (pendingFollowUpReply) {
          updateStructuredState(
            session,
            message,
            category,
            "consultation",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: pendingFollowUpReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: pendingFollowUpReply,
            category,
            intent: "consultation",
          };
        }

        const tradeoffReply = buildGeneratorTradeoffReply(message, category, session);

        if (tradeoffReply) {
          const focusedItem = getFocusedCatalogItem(message, category, session);
          categoryState.selectedItemId = focusedItem?.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "consultation",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.structured.stage = "objection_handling";
          session.structured.nextBestAction = "answer_with_context";
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: tradeoffReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: tradeoffReply,
            category,
            intent: "consultation",
          };
        }

        const focusedExplanationReply = buildFocusedOptionExplanationReply(message, category, session);

        if (focusedExplanationReply && isExplainCurrentChoiceFollowUp(normalizeText(message))) {
          const focusedItem = getFocusedCatalogItem(message, category, session);
          categoryState.selectedItemId = focusedItem?.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "consultation",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: focusedExplanationReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: focusedExplanationReply,
            category,
            intent: "consultation",
          };
        }
      }

      if (intent === "comparison") {
        const shortlistLogicReply = buildGeneratorShortlistLogicReply(message, category, session);

        if (shortlistLogicReply) {
          categoryState.selectedItemId =
            getGeneratorDecisionSet(session).balanced?.item.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "consultation",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.structured.stage = "objection_handling";
          session.structured.nextBestAction = "answer_with_context";
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: shortlistLogicReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: shortlistLogicReply,
            category,
            intent: "comparison",
          };
        }

        const threeWayReply = buildGeneratorThreeWayComparisonReply(message, category, session);

        if (threeWayReply) {
          categoryState.selectedItemId =
            getGeneratorDecisionSet(session).balanced?.item.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "comparison",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: threeWayReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: threeWayReply,
            category,
            intent: "comparison",
          };
        }

        const personalPickReply = buildGeneratorPersonalPickReply(message, category, session);

        if (personalPickReply) {
          categoryState.selectedItemId =
            getGeneratorDecisionSet(session).balanced?.item.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "comparison",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.structured.stage = "objection_handling";
          session.structured.nextBestAction = "answer_with_context";
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: personalPickReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: personalPickReply,
            category,
            intent: "comparison",
          };
        }

        const comparisonReply = buildComparisonOfRecommendedItemsReply(category, session);

        if (comparisonReply) {
          const preferredItem = pickPreferredRecommendedItem(category, session);
          categoryState.selectedItemId = preferredItem?.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "comparison",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: comparisonReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: comparisonReply,
            category,
            intent: "comparison",
          };
        }
      }

      if (intent === "contact_request") {
        const closingSummaryReply = buildClosingSummaryReply(message, category, session);

        if (closingSummaryReply) {
          const focusedItem = getFocusedCatalogItem(message, category, session);
          categoryState.selectedItemId = focusedItem?.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "contact_request",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: closingSummaryReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: closingSummaryReply,
            category,
            intent: "contact_request",
          };
        }

        if (category === "generator" && categoryState.pendingQuestionKey === "deal_confirmation") {
          if (isDealConfirmationReply(normalizeText(message))) {
            clearPendingQuestionState(categoryState);
          } else {
            const selectedConfirmationReply = buildSelectedGeneratorConfirmationReply(message, category, session);

            if (selectedConfirmationReply) {
              const focusedItem = getFocusedCatalogItem(message, category, session);
              categoryState.selectedItemId = focusedItem?.id || categoryState.selectedItemId;
              categoryState.pendingQuestionKey = "deal_confirmation";
              categoryState.pendingQuestionText = "Все верно, оставляем именно эту модель? Все подходит?";
              categoryState.pendingQuestionFacts = [];
              updateStructuredState(
                session,
                message,
                category,
                "contact_request",
                categoryState.criteria,
                analysis.topicScope,
              );
              session.history.push(
                {
                  role: "user",
                  content: message,
                  createdAt: Date.now(),
                },
                {
                  role: "assistant",
                  content: selectedConfirmationReply,
                  createdAt: Date.now(),
                },
              );

              trimHistory(session);

              return {
                reply: selectedConfirmationReply,
                category,
                intent: "contact_request",
                products: [],
              };
            }
          }
        }

        if (
          category === "generator" &&
          hasConcreteShortlistContext(session, category) &&
          session.structured.stage !== "closing_next_step" &&
          !isDealConfirmationReply(normalizeText(message))
        ) {
          const selectedConfirmationReply = buildSelectedGeneratorConfirmationReply(message, category, session);

          if (selectedConfirmationReply) {
            const focusedItem = getFocusedCatalogItem(message, category, session);
            categoryState.selectedItemId = focusedItem?.id || categoryState.selectedItemId;
            categoryState.pendingQuestionKey = "deal_confirmation";
            categoryState.pendingQuestionText = "Все верно, оставляем именно эту модель? Все подходит?";
            categoryState.pendingQuestionFacts = [];
            updateStructuredState(
              session,
              message,
              category,
              "contact_request",
              categoryState.criteria,
              analysis.topicScope,
            );
            session.history.push(
              {
                role: "user",
                content: message,
                createdAt: Date.now(),
              },
              {
                role: "assistant",
                content: selectedConfirmationReply,
                createdAt: Date.now(),
              },
            );

            trimHistory(session);

            return {
              reply: selectedConfirmationReply,
              category,
              intent: "contact_request",
              products: [],
            };
          }
        }

        const leadCaptureReply = buildLeadCaptureReply(message, category, session);

        if (leadCaptureReply) {
          const focusedItem = getFocusedCatalogItem(message, category, session);
          categoryState.selectedItemId = focusedItem?.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "contact_request",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: leadCaptureReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: leadCaptureReply,
            category,
            intent: "contact_request",
            products: [],
          };
        }

        const contactReply = buildContactRequestReply(message, category, session);

        if (contactReply) {
          const focusedItem = getFocusedCatalogItem(message, category, session);
          categoryState.selectedItemId = focusedItem?.id || categoryState.selectedItemId;
          updateStructuredState(
            session,
            message,
            category,
            "contact_request",
            categoryState.criteria,
            analysis.topicScope,
          );
          session.history.push(
            {
              role: "user",
              content: message,
              createdAt: Date.now(),
            },
            {
              role: "assistant",
              content: contactReply,
              createdAt: Date.now(),
            },
          );

          trimHistory(session);

          return {
            reply: contactReply,
            category,
            intent: "contact_request",
          };
        }
      }

      const rankingCriterion = detectSearchRankingCriterion(message, categoryState.criteria);
      const reuseCandidatePool = shouldReuseCandidatePool(category, rankingCriterion, criteriaPatch, session);
      let appliedShortlistStrategy: ShortlistStrategy = reuseCandidatePool ? "rerank_candidate_pool" : "initial";
      const effectiveSearchQuery =
        applianceModelReply && category === "generator"
          ? [
              ...categoryState.criteria.applianceSummary.slice(0, 4),
              ...categoryState.criteria.applications,
              ...categoryState.criteria.fuels,
            ]
              .filter(Boolean)
              .join(" ")
          : message;

      let result = searchCatalog({
        category,
        criteria: categoryState.criteria,
        query: effectiveSearchQuery,
        session,
        candidatePool: reuseCandidatePool ? categoryState.candidatePool : undefined,
        rankingCriterion,
        shortlistStrategy: reuseCandidatePool ? "rerank_candidate_pool" : "initial",
      });

      if (
        category === "generator" &&
        rankingCriterion !== null &&
        (!reuseCandidatePool || rankingCriterion === "more_options" || result.items.length < 3)
      ) {
        const rebuiltResult = searchCatalog({
          category,
          criteria: categoryState.criteria,
          query: effectiveSearchQuery,
          session,
          rankingCriterion,
          shortlistStrategy: "rebuild_shortlist_from_catalog",
        });

        const rebuiltPoolSize = rebuiltResult.candidatePool?.length || 0;
        const currentPoolSize = result.candidatePool?.length || 0;
        if (
          rebuiltResult.items.length > result.items.length ||
          rebuiltPoolSize > currentPoolSize ||
          rankingCriterion === "more_options"
        ) {
          result = rebuiltResult;
          appliedShortlistStrategy = "rebuild_shortlist_from_catalog";
        }
      }

      if (shouldAskGeneratorPriority(result, category, session)) {
        result.status = "clarify";
        result.items = [];
        result.askedFieldKey = "generator_priority";
        result.nextQuestion =
          "Чтобы не засыпать вас похожими вариантами, подскажите один приоритет: важнее потише и компактнее или максимально подешевле?";
      }

      if (
        result.askedFieldKey === "generator_priority" &&
        (categoryState.criteria.fuels.includes("dizel") || categoryState.criteria.applications.includes("rezerv"))
      ) {
        result.nextQuestion =
          "Чтобы не засыпать вас похожими дизельными вариантами, подскажите один приоритет: важнее подешевле или удобнее именно под резерв — со спокойным запасом и более уверенным запуском?";
      }

      if (category === "generator" && result.status === "recommend" && categoryState.criteria.needsUsbOutput === true) {
        const verifiedCandidates = await pickVerifiedUsbCandidates(
          [
            ...result.items,
            ...result.closestItems.filter((candidate) => !result.items.some((item) => item.item.id === candidate.item.id)),
          ],
          categoryState.criteria,
        );

        if (verifiedCandidates.length > 0) {
          result.items = verifiedCandidates;
          result.closestItems = [
            ...verifiedCandidates,
            ...result.closestItems.filter((candidate) => !verifiedCandidates.some((verified) => verified.item.id === candidate.item.id)),
          ];
        } else {
          result.status = "no_match";
          result.items = [];
          result.noMatchReason =
            "РџРѕ РїРѕРґС…РѕРґСЏС‰РёРј РїРѕ РјРѕС‰РЅРѕСЃС‚Рё РјРѕРґРµР»СЏРј РІСЃС‚СЂРѕРµРЅРЅС‹Р№ USB СЃРµР№С‡Р°СЃ РЅРµ СѓРґР°Р»РѕСЃСЊ РЅР°РґРµР¶РЅРѕ РїРѕРґС‚РІРµСЂРґРёС‚СЊ РЅРё РїРѕ РєР°СЂС‚РѕС‡РєРµ С‚РѕРІР°СЂР°, РЅРё РїРѕ РґРѕРїРѕР»РЅРёС‚РµР»СЊРЅС‹Рј РѕС‚РєСЂС‹С‚С‹Рј РёСЃС‚РѕС‡РЅРёРєР°Рј. Р§С‚РѕР±С‹ РЅРµ РІРІРµСЃС‚Рё РІР°СЃ РІ Р·Р°Р±Р»СѓР¶РґРµРЅРёРµ, РЅРµ Р±СѓРґСѓ РїСЂРёРїРёСЃС‹РІР°С‚СЊ USB С‚Р°Рј, РіРґРµ РѕРЅ РЅРµ РїРѕРґС‚РІРµСЂР¶РґРµРЅ.";
        }
      }

      const previousAsked =
        Boolean(result.askedFieldKey) && categoryState.askedFieldKeys.includes(result.askedFieldKey!);

      const reply = await buildAssistantReply(
        {
          category,
          intent,
          topicScope: analysis.topicScope,
          query: message,
          criteria: categoryState.criteria,
          result,
          session,
          previousAsked,
        },
        client,
      );
      const shouldRenderProducts =
        result.status === "recommend" &&
        (intent === "product_search" || intent === "refine_search" || intent === "pricing" || intent === "availability");
      const products = shouldRenderProducts ? await buildProductCards(result.items, categoryState.criteria) : [];

      if (
        intent === "consultation" &&
        (isGeneratorCompatibilityTrustFollowUp(message, category, session) ||
          isGeneratorAvrMythFollowUp(message, category, session))
      ) {
        updateStructuredState(
          session,
          message,
          category,
          "consultation",
          categoryState.criteria,
          analysis.topicScope,
          result,
        );
        session.structured.stage = "objection_handling";
        session.structured.nextBestAction = "answer_with_context";
      }

      if (result.askedFieldKey && !categoryState.askedFieldKeys.includes(result.askedFieldKey)) {
        categoryState.askedFieldKeys.push(result.askedFieldKey);
      }

      updatePendingQuestionState(categoryState, category, result);

      if (result.candidatePool?.length) {
        categoryState.candidatePool = result.candidatePool;
      }

      if (result.items.length > 0) {
        categoryState.currentShortlist = result.items;
        categoryState.lastRecommendedIds = result.items.map((candidate) => candidate.item.id);
        categoryState.selectedItemId = result.items.length === 1 ? result.items[0]!.item.id : null;
        categoryState.shortlistStrategy = result.shortlistStrategy ?? (rankingCriterion !== null ? appliedShortlistStrategy : null);
        categoryState.lastRankingCriterion = result.rankingCriterion ?? null;
        session.seenItemIds.push(...categoryState.lastRecommendedIds);
      } else if (rankingCriterion !== null) {
        categoryState.shortlistStrategy = result.shortlistStrategy ?? appliedShortlistStrategy;
        categoryState.lastRankingCriterion = result.rankingCriterion ?? rankingCriterion;
      }

      session.history.push(
        {
          role: "user",
          content: message,
          createdAt: Date.now(),
        },
        {
          role: "assistant",
          content: reply,
          createdAt: Date.now(),
        },
      );

      trimHistory(session);

      return {
        reply,
        category,
        intent,
        products,
      };
    },
  };
}

