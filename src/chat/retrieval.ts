import { catalogStore, type CatalogStore } from "./catalog.js";
import type {
  CatalogItem,
  ChatCategory,
  RankingCriterion,
  SearchCandidate,
  SearchCriteria,
  SearchResult,
  SessionData,
  ShortlistStrategy,
} from "./types.js";
import { countTokenOverlap, includesAny, normalizeText, toPrettyPrice, tokenize } from "./text.js";

type SearchContext = {
  category: ChatCategory;
  criteria: SearchCriteria;
  query: string;
  session: SessionData;
  store?: CatalogStore;
  candidatePool?: SearchCandidate[];
  rankingCriterion?: RankingCriterion | null;
  shortlistStrategy?: ShortlistStrategy | null;
};

function prettifyCriterion(value: string): string {
  const dictionary: Record<string, string> = {
    benzin: "бензин",
    dizel: "дизель",
    gaz: "газ",
    elektro: "электро",
    akkumulyator: "аккумулятор",
    bruschatka: "брусчатка",
    shcheben: "щебень",
    grunt: "грунт",
    pesok: "песок",
    asfalt: "асфальт",
    beton: "бетон",
    zhelezobeton: "железобетон",
    kirpich: "кирпич",
    kamen: "камень",
    dom: "дом / дача",
    rezerv: "резерв",
    stroyka: "стройка",
    vyezd: "выезд",
    transheya: "траншея",
    armatura: "арматура",
    "uplotnenie grunta": "уплотнение грунта",
  };

  return dictionary[value] || value;
}

function normalizeIdentifier(value: string): string {
  return value.replace(/[^a-z0-9]+/g, "");
}

function isDomesticGeneratorScenario(criteria: SearchCriteria): boolean {
  return (
    criteria.applications.includes("dom") ||
    criteria.applications.includes("garazh") ||
    criteria.applications.includes("rezerv") ||
    criteria.needsUsbOutput === true ||
    criteria.needsQuiet === true ||
    ((criteria.estimatedPeakKw ?? 99) <= 4.5 && (criteria.estimatedRunningKw ?? 99) <= 3.2)
  );
}

function buildGeneratorClarifyQuestion(criteria: SearchCriteria): string {
  if (criteria.applications.includes("garazh")) {
    return "Понял, генератор нужен под гараж. Подскажите теперь, что именно будет работать от него в первую очередь: холодильник, свет, ворота, инструмент, микроволновка или что-то еще?";
  }

  if (criteria.applications.includes("rezerv")) {
    return "Понял, генератор нужен как резерв. Подскажите теперь, что именно должно держаться при отключении: насос, холодильник, свет, котел, роутер или что-то еще?";
  }

  if (criteria.applications.includes("dom")) {
    return "Понял, генератор нужен под бытовой сценарий. Подскажите теперь, что именно будет работать от него в первую очередь: насос, холодильник, освещение, чайник или что-то еще?";
  }

  if (criteria.applications.includes("stroyka")) {
    return "Понял, генератор нужен под стройку. Подскажите теперь, какой именно инструмент или оборудование будет работать от него в первую очередь?";
  }

  return "Подскажите, генератор нужен под дом и дачу, стройку или резерв, и что именно будет работать от него в первую очередь?";
}

function isExplicitGeneratorCatalogBrowse(query: string, criteria: SearchCriteria): boolean {
  const normalized = normalizeText(query);
  const browseCue = includesAny(normalized, [
    "pokazhi",
    "pokazhite",
    "spisok",
    "vse modeli",
    "kakie est",
    "varianty",
    "iz kataloga",
    "po katalogu",
    "3 varianta",
    "5 variantov",
  ]);
  const consultCue = includesAny(normalized, [
    "nuzhen",
    "nuzhna",
    "nuzhny",
    "pomogi",
    "pomogite",
    "podberi",
    "nedorog",
    "podeshevle",
    "dlya doma",
    "dlya dachi",
    "rezerv",
    "budet rabotat",
  ]);

  if (!browseCue) {
    return false;
  }

  if (criteria.applianceSummary.length || criteria.applications.length) {
    return false;
  }

  return !consultCue || includesAny(normalized, ["vse modeli", "spisok", "iz kataloga"]);
}

function needsGeneratorDiscoveryBeforeRecommendation(criteria: SearchCriteria, query: string): boolean {
  if (criteria.applianceSummary.length) {
    return false;
  }

  if (!criteria.targetPowerKw) {
    return true;
  }

  if (isExplicitGeneratorCatalogBrowse(query, criteria)) {
    return false;
  }

  return (
    !criteria.applications.length ||
    criteria.voltageConfirmed !== true ||
    criteria.budgetMax !== null ||
    criteria.preferBudget === true ||
    criteria.preferPremium === true ||
    criteria.needsQuiet === true
  );
}

function getDesiredGeneratorPowerKw(criteria: SearchCriteria): number | null {
  return criteria.recommendedPowerKw ?? criteria.targetPowerKw ?? criteria.estimatedPeakKw ?? criteria.maxPowerKw;
}

function buildGeneratorPriorityQuestion(criteria: SearchCriteria): string {
  if (criteria.fuels.includes("dizel") || criteria.applications.includes("rezerv")) {
    return "Чтобы не засыпать вас похожими дизельными вариантами, подскажите один приоритет: важнее подешевле или удобнее именно под резерв — со спокойным запасом и более уверенным запуском?";
  }

  return "Чтобы не засыпать вас похожими вариантами, подскажите один приоритет: важнее потише и компактнее или максимально подешевле?";
}

function buildGeneratorMandatoryQuestion(
  criteria: SearchCriteria,
  askedFieldKeys: string[],
): { askedFieldKey: string; nextQuestion: string } | null {
  if (!criteria.applianceSummary.length) {
    return null;
  }

  const alreadyAskedMandatory = askedFieldKeys.includes("generator_mandatory");
  const missing: string[] = [];
  const hasPump = criteria.applianceSummary.some((entry) => normalizeText(entry).includes("nasos"));

  if (hasPump && criteria.pumpDetailsConfirmed === null) {
    missing.push("что это за насос: скважинный, дренажный или циркуляционный, и если знаете — какая модель или хотя бы мощность");
  }

  if (criteria.voltageConfirmed !== true && !alreadyAskedMandatory) {
    missing.push("все ли у вас 220 В или есть 380 В");
  }

  // Only ask once — if already asked and user still hasn't answered, assume simultaneous (safer for sizing)
  if (criteria.simultaneousLoadConfirmed === null && !alreadyAskedMandatory) {
    missing.push("что из этого будет работать одновременно, а что включается эпизодически");
  }

  if (criteria.applications.includes("rezerv") && criteria.needsAutostart === null && !alreadyAskedMandatory) {
    missing.push("нужен ли автозапуск");
  }

  if (!missing.length) {
    return null;
  }

  const intro = criteria.applications.includes("rezerv")
    ? "Чтобы не промахнуться с резервным генератором,"
    : "Чтобы не промахнуться по подбору,";

  const body =
    missing.length === 1
      ? `${missing[0]}?`
      : `${missing.slice(0, -1).join("; ")}; и ${missing[missing.length - 1]}?`;

  return {
    askedFieldKey: "generator_mandatory",
    nextQuestion: `${intro} уточните, пожалуйста, ${body}`,
  };
}

function inferDefaultGeneratorFuel(criteria: SearchCriteria): "benzin" | "dizel" | null {
  if (criteria.fuels.includes("benzin")) return "benzin";
  if (criteria.fuels.includes("dizel")) return "dizel";

  const desiredPowerKw = getDesiredGeneratorPowerKw(criteria);
  const reserveScenario = criteria.applications.includes("rezerv");

  if (
    isDomesticGeneratorScenario(criteria) &&
    !criteria.applications.includes("stroyka") &&
    !reserveScenario &&
    criteria.phases !== 3 &&
    (desiredPowerKw === null || desiredPowerKw <= 5.5)
  ) {
    return "benzin";
  }

  return null;
}

function inferGeneratorPhaseFromName(nameText: string): 1 | 3 | null {
  if (includesAny(nameText, ["t400", "400v", "400 v", "380v", "380 v", "trehfaz", "3 faz"])) {
    return 3;
  }

  if (includesAny(nameText, ["o230", "230v", "230 v", "odnofaz", "1 faz"])) {
    return 1;
  }

  return null;
}

function shouldForceDomesticInverter(criteria: SearchCriteria): boolean {
  if (criteria.needsInverter === true) return true;

  const desiredPowerKw = getDesiredGeneratorPowerKw(criteria);

  return (
    isDomesticGeneratorScenario(criteria) &&
    (criteria.needsQuiet === true || criteria.needsUsbOutput === true) &&
    !criteria.fuels.includes("dizel") &&
    !criteria.applications.includes("stroyka") &&
    criteria.phases !== 3 &&
    desiredPowerKw !== null &&
    desiredPowerKw <= 4.5
  );
}

function isStrictlySuitableGenerator(item: CatalogItem, criteria: SearchCriteria): boolean {
  if (item.powerKw === null) {
    return false;
  }

  const domesticScenario = isDomesticGeneratorScenario(criteria);
  const desiredPowerKw = getDesiredGeneratorPowerKw(criteria);
  const strictMinPowerKw = Math.max(criteria.minPowerKw ?? 0, criteria.estimatedPeakKw ?? 0);
  const strictMaxPowerKw =
    criteria.maxPowerKw ??
    (domesticScenario && desiredPowerKw !== null ? Number((desiredPowerKw + 3.2).toFixed(1)) : null);

  if (strictMinPowerKw > 0 && item.powerKw < strictMinPowerKw) {
    return false;
  }

  if (strictMaxPowerKw !== null && item.powerKw > strictMaxPowerKw) {
    return false;
  }

  return true;
}

function isIndustrialGenerator(item: CatalogItem): boolean {
  const fuelText = normalizeText(item.fuel);

  return (
    item.inContainer ||
    item.phases === 3 ||
    (item.weightKg ?? 0) >= 120 ||
    (fuelText.includes("dizel") && (item.powerKw ?? 0) >= 5.5) ||
    (item.powerKw ?? 0) >= 8
  );
}

function hardReject(item: CatalogItem, category: ChatCategory, criteria: SearchCriteria): boolean {
  if (category === "generator") {
    const domesticScenario = isDomesticGeneratorScenario(criteria);
    const reserveScenario = criteria.applications.includes("rezerv");
    const defaultFuel = inferDefaultGeneratorFuel(criteria);
    const forceDomesticInverter = shouldForceDomesticInverter(criteria);
    const desiredPowerKw = getDesiredGeneratorPowerKw(criteria);
    const fuelText = normalizeText(item.fuel);
    const nameText = normalizeText(item.name);
    const overbuiltForLightDomesticUse =
      isIndustrialGenerator(item) &&
      (
        item.inContainer ||
        item.phases === 3 ||
        (item.weightKg ?? 0) >= 180 ||
        (desiredPowerKw === null ? (item.powerKw ?? 0) >= 8 : (item.powerKw ?? 0) >= desiredPowerKw + 4)
      );

    if (item.powerKw === null) {
      return true;
    }

    if (includesAny(nameText, ["ats", "blok avtomat", "avtomaticheskogo upravleniya", "avr panel"])) {
      return true;
    }

    if (!criteria.fuels.includes("akkumulyator") && fuelText.includes("akkumulyator")) {
      return true;
    }

    if (criteria.fuels.length && item.fuel && !criteria.fuels.some((fuel) => normalizeText(item.fuel).includes(fuel))) {
      return true;
    }

    if (!criteria.applications.includes("svarka") && item.searchableText.includes("svarochn")) {
      return true;
    }

    if (criteria.minPowerKw !== null && item.powerKw !== null && item.powerKw < criteria.minPowerKw) {
      return true;
    }

    if (criteria.maxPowerKw !== null && item.powerKw !== null && item.powerKw > criteria.maxPowerKw) {
      return true;
    }

    if (criteria.wantsCanopy === true && !item.inCanopy) return true;
    if (criteria.wantsContainer === true && !item.inContainer) return true;
    if (criteria.needsInverter === true && !item.inverter) return true;
    if (criteria.phases) {
      const inferredPhases = item.phases ?? inferGeneratorPhaseFromName(nameText);
      if (inferredPhases && inferredPhases !== criteria.phases) {
        return true;
      }
    }

    if (forceDomesticInverter && !item.inverter) {
      return true;
    }

    if (domesticScenario && defaultFuel === "benzin" && fuelText.includes("dizel")) {
      return true;
    }

    if (domesticScenario && criteria.needsQuiet === true && !item.inverter) {
      return true;
    }

    if (domesticScenario && criteria.needsQuiet === true && fuelText.includes("dizel")) {
      return true;
    }

    if (
      domesticScenario &&
      !reserveScenario &&
      !criteria.fuels.includes("dizel") &&
      !criteria.applications.includes("stroyka") &&
      overbuiltForLightDomesticUse
    ) {
      return true;
    }
  }

  if (category === "plate") {
    if (criteria.needsReversible === true && !item.reversible) return true;
    if (criteria.wantsStraightPlate === true && !item.isStraightPlate) return true;
  }

  if (category === "cutter") {
    if (criteria.wantsHandheld === true && !item.isHandheldCutter) return true;
    if (criteria.wantsFloorSaw === true && !item.isFloorCutter) return true;
    if (criteria.fuels.length && item.fuel && !criteria.fuels.some((fuel) => normalizeText(item.fuel).includes(fuel))) {
      return true;
    }
  }

  if (category === "rebar") {
    if (criteria.productMode === "bend" && !normalizeText(item.name).includes("gibk")) return true;
    if (criteria.productMode === "cut" && !normalizeText(item.name).includes("rezk")) return true;
  }

  if (criteria.brands.length && item.brand) {
    const brandText = normalizeText(item.brand);
    if (!criteria.brands.some((brand) => brandText.includes(brand))) {
      return true;
    }
  }

  return false;
}

function pushReason(reasons: string[], reason: string, points: number): number {
  reasons.push(reason);
  return points;
}

function scoreByPrice(item: CatalogItem, criteria: SearchCriteria): { delta: number; reasons: string[] } {
  const reasons: string[] = [];
  let delta = 0;

  if (criteria.budgetMax && item.priceValue !== null) {
    if (item.priceValue <= criteria.budgetMax) {
      delta += pushReason(reasons, `укладывается в бюджет ${toPrettyPrice(criteria.budgetMax)}`, 8);
    } else {
      delta -= 14;
    }
  }

  if (criteria.budgetMin && item.priceValue !== null && item.priceValue >= criteria.budgetMin) {
    delta += pushReason(reasons, "попадает в нужный ценовой диапазон", 4);
  }

  if (criteria.preferBudget === true && item.priceValue !== null) {
    delta += Math.max(0, 8 - item.priceValue / 100_000);
  }

  if (criteria.preferPremium === true && item.priceValue !== null) {
    delta += Math.min(6, item.priceValue / 150_000);
  }

  return { delta, reasons };
}

function scoreGenerators(item: CatalogItem, criteria: SearchCriteria, queryTokens: string[]): SearchCandidate | null {
  if (hardReject(item, "generator", criteria)) return null;
  if (!isStrictlySuitableGenerator(item, criteria)) return null;

  const domesticScenario = isDomesticGeneratorScenario(criteria);
  const desiredPowerKw = getDesiredGeneratorPowerKw(criteria);
  const defaultFuel = inferDefaultGeneratorFuel(criteria);
  const forceDomesticInverter = shouldForceDomesticInverter(criteria);
  const fuelText = normalizeText(item.fuel);

  let score = 20;
  const reasons: string[] = [];

  if (desiredPowerKw !== null && item.powerKw !== null) {
    const diff = Math.abs(item.powerKw - desiredPowerKw);
    score += Math.max(-18, 28 - diff * (domesticScenario ? 10 : 6));

    if (diff <= (domesticScenario ? 0.8 : 1.2)) {
      reasons.push(`мощность близка к нужному диапазону около ${desiredPowerKw} кВт`);
    }
  }

  if (criteria.estimatedPeakKw !== null && item.powerKw !== null) {
    score += item.powerKw >= criteria.estimatedPeakKw * 1.08 ? 10 : -22;
  }

  if (domesticScenario && item.powerKw !== null && desiredPowerKw !== null && item.powerKw > desiredPowerKw + 2.6) {
    score -= Math.min(18, Math.round((item.powerKw - desiredPowerKw) * 4));
  }

  if (criteria.minPowerKw !== null && item.powerKw !== null) score += item.powerKw >= criteria.minPowerKw ? 8 : -18;
  if (criteria.maxPowerKw !== null && item.powerKw !== null) score += item.powerKw <= criteria.maxPowerKw ? 8 : -18;

  if ((criteria.needsQuiet === true || criteria.needsUsbOutput === true || forceDomesticInverter) && item.inverter) {
    score += pushReason(reasons, "инверторный формат лучше подходит для бытового сценария и чувствительной электроники", 14);
  }

  if (forceDomesticInverter && item.inverter) {
    score += 12;
  }

  if (criteria.needsPortable === true && (item.portable || (item.weightKg ?? 999) <= 40 || (item.powerKw ?? 99) <= 4)) {
    score += pushReason(reasons, "не выглядит избыточным для дачи и выездного сценария", 10);
  }

  if (criteria.needsReserve === true && (item.avr || item.inverter)) {
    score += pushReason(reasons, "подходит для резервного питания бытовой нагрузки", 7);
  }

  if (criteria.needsAutostart === true) {
    if (item.avr) {
      score += pushReason(reasons, "есть база под сценарий с автозапуском и резервом", 18);
    } else {
      score -= 10;
    }
  }

  if (criteria.fuels.length && item.fuel) {
    score += pushReason(reasons, `нужное топливо: ${item.fuel}`, 8);
  }

  if (!criteria.fuels.length && defaultFuel === "benzin" && fuelText.includes("benzin")) {
    score += pushReason(reasons, "бензиновый формат логичнее для бытового сценария, редких выездов и нагрузки без лишней тяжести", 10);
  }

  if (criteria.wantsCanopy === true && item.inCanopy) score += pushReason(reasons, "исполнение в кожухе", 10);
  if (criteria.wantsContainer === true && item.inContainer) score += pushReason(reasons, "исполнение в контейнере", 10);

  if (criteria.phases && item.phases === criteria.phases) {
    score += pushReason(reasons, `${criteria.phases === 3 ? "трехфазный" : "однофазный"} вариант`, 8);
  }

  if (domesticScenario) {
    if (item.phases === 1) score += 8;
    if (fuelText.includes("benzin")) score += defaultFuel === "benzin" ? 14 : 9;
    if (fuelText.includes("dizel")) score -= defaultFuel === "benzin" ? 30 : 14;
    if ((item.weightKg ?? 999) <= 45) score += 7;
    if ((item.weightKg ?? 999) <= 65) score += 4;
    if ((item.weightKg ?? 0) >= 90) score -= 8;
    if ((item.weightKg ?? 0) >= 120) score -= 14;
    if (item.inCanopy || item.inContainer) score -= 14;
  }

  score += countTokenOverlap(queryTokens, item.searchableText) * 2;

  const priceScore = scoreByPrice(item, criteria);
  score += priceScore.delta;
  reasons.push(...priceScore.reasons);

  return { item, score, reasons };
}

function scorePlates(item: CatalogItem, criteria: SearchCriteria, queryTokens: string[]): SearchCandidate | null {
  if (hardReject(item, "plate", criteria)) return null;

  let score = 20;
  const reasons: string[] = [];

  if (criteria.targetWeightKg !== null && item.weightKg !== null) {
    const diff = Math.abs(item.weightKg - criteria.targetWeightKg);
    score += Math.max(0, 20 - diff / 5);
    if (diff <= 15) reasons.push(`масса близка к ${criteria.targetWeightKg} кг`);
  }

  if (criteria.minWeightKg !== null && item.weightKg !== null) score += item.weightKg >= criteria.minWeightKg ? 6 : -12;
  if (criteria.maxWeightKg !== null && item.weightKg !== null) score += item.weightKg <= criteria.maxWeightKg ? 6 : -12;
  if (criteria.needsReversible === true && item.reversible) score += pushReason(reasons, "реверсивная плита", 10);
  if (criteria.wantsStraightPlate === true && item.isStraightPlate) score += pushReason(reasons, "прямоходный вариант", 8);

  if (criteria.surfaces.includes("bruschatka") && item.isStraightPlate && (item.weightKg ?? 999) <= 110) {
    score += pushReason(reasons, "подходит для брусчатки и аккуратного уплотнения", 12);
  }

  if (
    (criteria.surfaces.includes("shcheben") || criteria.surfaces.includes("grunt")) &&
    (item.reversible || (item.weightKg ?? 0) >= 90)
  ) {
    score += pushReason(reasons, "лучше работает на более плотном основании", 10);
  }

  if (criteria.fuels.length && item.fuel && criteria.fuels.some((fuel) => normalizeText(item.fuel).includes(fuel))) {
    score += pushReason(reasons, `нужный тип привода: ${item.fuel}`, 6);
  }

  score += countTokenOverlap(queryTokens, item.searchableText) * 2;

  const priceScore = scoreByPrice(item, criteria);
  score += priceScore.delta;
  reasons.push(...priceScore.reasons);

  return { item, score, reasons };
}

function scoreCutters(item: CatalogItem, criteria: SearchCriteria, queryTokens: string[]): SearchCandidate | null {
  if (hardReject(item, "cutter", criteria)) return null;

  let score = 20;
  const reasons: string[] = [];

  if (criteria.wantsHandheld === true && item.isHandheldCutter) score += pushReason(reasons, "ручной формат", 10);
  if (criteria.wantsFloorSaw === true && item.isFloorCutter) score += pushReason(reasons, "формат швонарезчика", 10);

  if (criteria.targetDepthMm !== null && item.bladeSizeInch !== null) {
    const preferredSize = criteria.targetDepthMm <= 100 ? 12 : criteria.targetDepthMm <= 125 ? 14 : 16;
    const diff = Math.abs(item.bladeSizeInch - preferredSize);
    score += Math.max(0, 18 - diff * 8);
    if (diff === 0) reasons.push(`диск ${item.bladeSizeInch}" ближе к нужной глубине реза`);
  }

  if (criteria.materials.includes("asfalt") && item.isFloorCutter) {
    score += pushReason(reasons, "удобен под резку асфальта и швов", 10);
  }

  if ((criteria.materials.includes("beton") || criteria.materials.includes("zhelezobeton")) && item.isHandheldCutter) {
    score += pushReason(reasons, "подходит под ручную резку бетона", 8);
  }

  if (criteria.fuels.length && item.fuel && criteria.fuels.some((fuel) => normalizeText(item.fuel).includes(fuel))) {
    score += pushReason(reasons, `нужный привод: ${item.fuel}`, 6);
  }

  score += countTokenOverlap(queryTokens, item.searchableText) * 2;

  const priceScore = scoreByPrice(item, criteria);
  score += priceScore.delta;
  reasons.push(...priceScore.reasons);

  return { item, score, reasons };
}

function scoreRammers(item: CatalogItem, criteria: SearchCriteria, queryTokens: string[]): SearchCandidate | null {
  if (hardReject(item, "rammer", criteria)) return null;

  let score = 18;
  const reasons: string[] = [];

  if (criteria.applications.includes("transheya")) {
    score += pushReason(reasons, "формат подходит для узких зон и траншей", 8);
  }

  if (criteria.fuels.length && item.fuel && criteria.fuels.some((fuel) => normalizeText(item.fuel).includes(fuel))) {
    score += pushReason(reasons, `нужное топливо: ${item.fuel}`, 6);
  }

  score += countTokenOverlap(queryTokens, item.searchableText) * 2;

  const priceScore = scoreByPrice(item, criteria);
  score += priceScore.delta;
  reasons.push(...priceScore.reasons);

  return { item, score, reasons };
}

function scoreRebar(item: CatalogItem, criteria: SearchCriteria, queryTokens: string[]): SearchCandidate | null {
  if (hardReject(item, "rebar", criteria)) return null;

  let score = 18;
  const reasons: string[] = [];

  if (criteria.productMode === "bend" && normalizeText(item.name).includes("gibk")) {
    score += pushReason(reasons, "станок для гибки арматуры", 12);
  }

  if (criteria.productMode === "cut" && normalizeText(item.name).includes("rezk")) {
    score += pushReason(reasons, "станок для резки арматуры", 12);
  }

  if (criteria.targetDiameterMm !== null && item.rebarCapacityMm !== null) {
    const diff = Math.abs(item.rebarCapacityMm - criteria.targetDiameterMm);
    score += Math.max(0, 16 - diff);
    if (diff <= 5) reasons.push(`модель рядом с диаметром ${criteria.targetDiameterMm} мм`);
  }

  score += countTokenOverlap(queryTokens, item.searchableText) * 2;

  const priceScore = scoreByPrice(item, criteria);
  score += priceScore.delta;
  reasons.push(...priceScore.reasons);

  return { item, score, reasons };
}

function scoreGeneric(item: CatalogItem, criteria: SearchCriteria, queryTokens: string[]): SearchCandidate | null {
  let score = countTokenOverlap(queryTokens, item.searchableText) * 3;

  for (const token of queryTokens) {
    if (item.searchableTokens.includes(token)) {
      score += 2;
    }
  }

  if (criteria.brands.length && item.brand) {
    const brandText = normalizeText(item.brand);
    if (criteria.brands.some((brand) => brandText.includes(brand))) {
      score += 8;
    }
  }

  if (criteria.fuels.length && item.fuel && criteria.fuels.some((fuel) => normalizeText(item.fuel).includes(fuel))) {
    score += 4;
  }

  if (score <= 0) return null;

  const reasons: string[] = [];
  const priceScore = scoreByPrice(item, criteria);
  score += priceScore.delta;
  reasons.push(...priceScore.reasons);

  return { item, score, reasons };
}

function scoreSpareParts(item: CatalogItem, criteria: SearchCriteria, queryTokens: string[]): SearchCandidate | null {
  let score = 0;
  const reasons: string[] = [];
  const itemIdentifierPool = new Set<string>([
    ...item.searchableTokens.map(normalizeIdentifier),
    normalizeIdentifier(item.searchableText),
    normalizeIdentifier(item.sku || ""),
  ]);

  for (const partNumber of criteria.partNumbers) {
    const normalizedPartNumber = normalizeIdentifier(partNumber);
    if (normalizedPartNumber && itemIdentifierPool.has(normalizedPartNumber)) {
      score += pushReason(reasons, `совпадает по артикулу ${partNumber}`, 120);
    }
  }

  if (criteria.brands.length && item.brand) {
    const brandText = normalizeText(item.brand);
    if (criteria.brands.some((brand) => brandText.includes(brand))) {
      score += pushReason(reasons, `бренд ${item.brand} совпадает с запросом`, 14);
    }
  }

  for (const equipmentModel of criteria.equipmentModels) {
    const normalizedModel = normalizeIdentifier(equipmentModel);
    if (
      normalizedModel &&
      (itemIdentifierPool.has(normalizedModel) || normalizeIdentifier(item.searchableText).includes(normalizedModel))
    ) {
      score += pushReason(reasons, `есть привязка к модели ${equipmentModel}`, 28);
    }
  }

  for (const hint of criteria.partDescriptionHints) {
    if (item.searchableText.includes(hint)) {
      score += pushReason(reasons, `в описании есть "${hint}"`, 12);
    }
  }

  score += countTokenOverlap(queryTokens, item.searchableText) * 2;

  if (score <= 0) {
    return null;
  }

  return { item, score, reasons };
}

function dedupeByName(candidates: SearchCandidate[]): SearchCandidate[] {
  const seen = new Set<string>();

  return candidates.filter((candidate) => {
    const key = normalizeText(candidate.item.name);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function categoryPool(store: CatalogStore, category: ChatCategory): CatalogItem[] {
  return category === "general" ? store.items : store.byChatCategory[category] || [];
}

function sortCandidatesByPrice(candidates: SearchCandidate[]): SearchCandidate[] {
  return [...candidates].sort((a, b) => {
    const aPrice = a.item.priceValue ?? Number.MAX_SAFE_INTEGER;
    const bPrice = b.item.priceValue ?? Number.MAX_SAFE_INTEGER;
    if (aPrice !== bPrice) {
      return aPrice - bPrice;
    }

    return b.score - a.score;
  });
}

function pickGeneratorRecommendationItems(items: SearchCandidate[], criteria: SearchCriteria): SearchCandidate[] {
  if (!items.length) {
    return [];
  }

  const recommendedCount = items.length > 8 ? Math.ceil(items.length * 0.5) : items.length;

  if (criteria.preferPremium === true || criteria.needsAutostart === true) {
    return sortCandidatesByPrice(items.slice(0, 8)).slice(0, Math.min(recommendedCount, items.length));
  }

  if (criteria.preferBudget === true) {
    return sortCandidatesByPrice(items).slice(0, Math.min(recommendedCount, items.length));
  }

  if (criteria.applications.includes("rezerv")) {
    return sortCandidatesByPrice(items.slice(0, 8)).slice(0, Math.min(recommendedCount, items.length));
  }

  return sortCandidatesByPrice(items.slice(0, 8)).slice(0, Math.min(recommendedCount, items.length));
}

function recommendOrClarify(
  category: ChatCategory,
  criteria: SearchCriteria,
  items: SearchCandidate[],
  query: string,
  askedFieldKeys: string[] = [],
): SearchResult {
  const topItems = category === "generator" ? pickGeneratorRecommendationItems(items, criteria) : items.slice(0, 3);
  const closestItems = items.slice(0, 5);
  const hasWideGeneratorChoice = category === "generator" && items.length > 6;
  const criteriaSummary: string[] = [];

  if (criteria.targetPowerKw !== null && criteria.targetPowerKw >= 0.1) criteriaSummary.push(`мощность около ${criteria.targetPowerKw} кВт`);
  if (criteria.estimatedRunningKw !== null && criteria.estimatedRunningKw >= 0.1) criteriaSummary.push(`рабочая нагрузка около ${criteria.estimatedRunningKw} кВт`);
  if (criteria.estimatedPeakKw !== null && criteria.estimatedPeakKw >= 0.1) criteriaSummary.push(`пусковой пик около ${criteria.estimatedPeakKw} кВт`);
  if (criteria.targetWeightKg !== null) criteriaSummary.push(`масса около ${criteria.targetWeightKg} кг`);
  if (criteria.targetDepthMm !== null) criteriaSummary.push(`глубина реза около ${criteria.targetDepthMm} мм`);
  if (criteria.fuels.length) criteriaSummary.push(`топливо: ${criteria.fuels.map(prettifyCriterion).join(", ")}`);
  if (category === "generator" && criteria.applications.length) {
    const applicationSummary = criteria.applications
      .slice(0, 2)
      .map((value) => (value === "garazh" ? "гараж" : prettifyCriterion(value)))
      .join(", ");

    criteriaSummary.push(`сценарий: ${applicationSummary}`);
  }
  if (criteria.brands.length) criteriaSummary.push(`бренд: ${criteria.brands.join(", ")}`);
  if (criteria.surfaces.length) criteriaSummary.push(`задача: ${criteria.surfaces.map(prettifyCriterion).join(", ")}`);
  if (criteria.materials.length) criteriaSummary.push(`материал: ${criteria.materials.map(prettifyCriterion).join(", ")}`);
  if (criteria.applianceSummary.length) criteriaSummary.push(...criteria.applianceSummary.slice(0, 3));
  if (criteria.targetDiameterMm !== null) criteriaSummary.push(`Диаметр около ${criteria.targetDiameterMm} мм`);
  if (criteria.partNumbers.length) criteriaSummary.push(`Артикул: ${criteria.partNumbers.slice(0, 2).join(", ")}`);
  if (criteria.equipmentModels.length) criteriaSummary.push(`Модель техники: ${criteria.equipmentModels.slice(0, 2).join(", ")}`);
  if (criteria.partDescriptionHints.length) criteriaSummary.push(`Деталь: ${criteria.partDescriptionHints.slice(0, 2).join(", ")}`);

  if (category === "generator" && needsGeneratorDiscoveryBeforeRecommendation(criteria, query)) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "generator_load",
      nextQuestion: buildGeneratorClarifyQuestion(criteria),
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (category === "generator") {
    const mandatoryQuestion = buildGeneratorMandatoryQuestion(criteria, askedFieldKeys);
    if (mandatoryQuestion) {
      return {
        category,
        status: "clarify",
        items: [],
        closestItems,
        askedFieldKey: mandatoryQuestion.askedFieldKey,
        nextQuestion: mandatoryQuestion.nextQuestion,
        criteriaSummary,
        noMatchReason: null,
      };
    }
  }

  if (
    category === "generator" &&
    hasWideGeneratorChoice &&
    criteria.preferBudget !== true &&
    criteria.preferPremium !== true &&
    criteria.needsQuiet !== true &&
    criteria.needsUsbOutput !== true &&
    !criteria.brands.length &&
    criteria.budgetMax === null &&
    criteria.budgetMin === null
  ) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "generator_priority",
      nextQuestion: buildGeneratorPriorityQuestion(criteria),
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (category === "plate" && !criteria.targetWeightKg && !criteria.surfaces.length && criteria.needsReversible !== true) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "plate_surface",
      nextQuestion: "Подскажите, что именно будете уплотнять: песок и щебень, брусчатку или что-то еще?",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (category === "diamond" && !criteria.materials.length && criteria.targetDiameterMm === null) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "diamond_material_diameter",
      nextQuestion: "Подскажите, по какому материалу нужен диск и какой нужен диаметр: 230, 350, 400 мм или другой?",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (category === "diamond" && !criteria.materials.length) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "diamond_material",
      nextQuestion: "Подскажите, диск нужен по бетону, железобетону, кирпичу, блоку или асфальту?",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (category === "diamond" && criteria.targetDiameterMm === null) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "diamond_diameter",
      nextQuestion: "Подскажите диаметр диска: 230, 350, 400, 450 мм или другой?",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (
    category === "cutter" &&
    !criteria.targetDepthMm &&
    !criteria.materials.length &&
    criteria.wantsHandheld !== true &&
    criteria.wantsFloorSaw !== true
  ) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "cutter_material_depth",
      nextQuestion: "Подскажите, что режете и какая нужна глубина реза, плюс нужен ручной бензорез или швонарезчик?",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (category === "rammer" && !criteria.applications.length) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "rammer_application",
      nextQuestion: "Подскажите, трамбовка нужна под траншею, грунт, песок или, например, под столбы?",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (category === "rebar" && !criteria.productMode) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "rebar_mode",
      nextQuestion: "Подскажите, нужен станок для резки арматуры или для гибки?",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (
    category === "spare_parts" &&
    !criteria.partNumbers.length &&
    !criteria.equipmentModels.length &&
    !criteria.partDescriptionHints.length
  ) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "spare_part_identifier",
      nextQuestion:
        "Чтобы не ошибиться с запчастью, подскажите хотя бы одно из трех: точный артикул, модель техники или как называется/выглядит деталь.",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (category === "spare_parts" && criteria.compatibilityRequested === true && !criteria.equipmentModels.length) {
    return {
      category,
      status: "clarify",
      items: [],
      closestItems,
      askedFieldKey: "spare_part_equipment_model",
      nextQuestion:
        "Чтобы честно подтвердить совместимость, нужна модель вашей техники или хотя бы серия/маркировка оборудования.",
      criteriaSummary,
      noMatchReason: null,
    };
  }

  if (topItems.length) {
    return {
      category,
      status: "recommend",
      items: topItems,
      closestItems,
      askedFieldKey: null,
      nextQuestion: null,
      criteriaSummary,
      noMatchReason: null,
    };
  }

  return {
    category,
    status: "no_match",
    items: [],
    closestItems,
    askedFieldKey: null,
    nextQuestion: null,
    criteriaSummary,
    noMatchReason: "В каталоге не нашел точного совпадения под эти параметры.",
  };
}

function detectRankingCriterionForSearch(query: string, criteria: SearchCriteria): RankingCriterion | null {
  const normalized = normalizeText(query);

  if (includesAny(normalized, ["bolshe variantov", "eshche varianty", "rasshir", "pokazhi bolshe", "bolshe modeley"])) {
    return "more_options";
  }

  if (includesAny(normalized, ["podeshevle", "deshevle", "byudzhetnee", "byudzhetn", "po cene", "budget"])) {
    return "price";
  }

  if (
    includesAny(normalized, [
      "potishe",
      "tishe",
      "ne shumn",
      "kompaktnee",
      "menshe razmer",
      "kompaktnyy",
      "shum vazhen",
      "shumnyy ne hochu",
      "sosedi",
    ])
  ) {
    return "quiet";
  }

  if (includesAny(normalized, ["nadezhnee", "nadezhnyy", "stabilnee", "pokrepche"])) {
    return "reliability";
  }

  if (includesAny(normalized, ["bolshim zapas", "s zapasom", "moshchnee", "pod rezerv", "spokoynee", "uverennyy zapusk"])) {
    return "reserve";
  }

  if (
    criteria.simultaneousLoadConfirmed === false &&
    criteria.preferPremium !== true &&
    criteria.needsAutostart !== true &&
    criteria.needsQuiet !== true
  ) {
    return "price";
  }

  if (criteria.preferBudget === true) return "price";
  if (criteria.needsQuiet === true) return "quiet";
  if (criteria.preferPremium === true || criteria.needsAutostart === true || criteria.applications.includes("rezerv")) {
    return "reserve";
  }

  return null;
}

export function detectSearchRankingCriterion(query: string, criteria: SearchCriteria): RankingCriterion | null {
  return detectRankingCriterionForSearch(query, criteria);
}

function buildExpandedCandidatePool(items: SearchCandidate[], category: ChatCategory): SearchCandidate[] {
  if (!items.length) {
    return [];
  }

  if (category !== "generator") {
    return items.slice(0, 18);
  }

  const topScore = items[0]?.score ?? 0;
  const floor = Math.max(6, topScore - 72);

  return items
    .filter((candidate) => candidate.score >= floor)
    .slice(0, 60);
}

function getReliabilityWeight(item: CatalogItem): number {
  const brand = normalizeText(item.brand || item.name);
  const brandWeights: Array<{ pattern: string; weight: number }> = [
    { pattern: "kubota", weight: 12 },
    { pattern: "zongshen", weight: 9 },
    { pattern: "a ipower", weight: 8 },
    { pattern: "aipower", weight: 8 },
    { pattern: "fubag", weight: 8 },
    { pattern: "energo", weight: 7 },
    { pattern: "champion", weight: 6 },
    { pattern: "daewoo", weight: 6 },
    { pattern: "tss", weight: 5 },
    { pattern: "sumec", weight: 4 },
    { pattern: "bison", weight: 4 },
    { pattern: "tor", weight: 3 },
  ];

  return brandWeights.find((entry) => brand.includes(entry.pattern))?.weight || 0;
}

function pickBalancedGeneratorAnchor(
  candidates: SearchCandidate[],
  criteria: SearchCriteria,
  mode: "quiet" | "reserve",
): SearchCandidate | undefined {
  if (!candidates.length) {
    return undefined;
  }

  const desiredPowerKw = getDesiredGeneratorPowerKw(criteria);
  const maxAllowedPowerKw =
    desiredPowerKw !== null
      ? Number(
          (
            desiredPowerKw +
            (mode === "reserve"
              ? criteria.needsAutostart === true || criteria.preferPremium === true || criteria.applications.includes("rezerv")
                ? 1.4
                : 1
              : 0.9)
          ).toFixed(1),
        )
      : null;

  const allowedCandidates = candidates.filter((candidate) => {
    const powerKw = candidate.item.powerKw;
    if (powerKw === null || maxAllowedPowerKw === null) {
      return true;
    }

    return powerKw <= maxAllowedPowerKw;
  });

  if (!allowedCandidates.length) {
    return candidates[0];
  }

  if (mode === "quiet") {
    const inverterCandidates = allowedCandidates.filter((candidate) => candidate.item.inverter);
    const priceFriendlyPool = inverterCandidates.length ? inverterCandidates : allowedCandidates;

    return [...priceFriendlyPool].sort((left, right) => {
      const leftPrice = left.item.priceValue ?? Number.MAX_SAFE_INTEGER;
      const rightPrice = right.item.priceValue ?? Number.MAX_SAFE_INTEGER;
      if (leftPrice !== rightPrice) {
        return leftPrice - rightPrice;
      }

      return right.score - left.score;
    })[0];
  }

  return allowedCandidates[0];
}

function sortGeneratorPoolByCriterion(
  candidates: SearchCandidate[],
  criteria: SearchCriteria,
  rankingCriterion: RankingCriterion,
): SearchCandidate[] {
  const desiredPowerKw = getDesiredGeneratorPowerKw(criteria);

  return [...candidates].sort((a, b) => {
    const aPrice = a.item.priceValue ?? Number.MAX_SAFE_INTEGER;
    const bPrice = b.item.priceValue ?? Number.MAX_SAFE_INTEGER;
    const aPower = a.item.powerKw ?? 0;
    const bPower = b.item.powerKw ?? 0;
    const aWeight = a.item.weightKg ?? Number.MAX_SAFE_INTEGER;
    const bWeight = b.item.weightKg ?? Number.MAX_SAFE_INTEGER;
    const aDiff = desiredPowerKw !== null ? Math.abs(aPower - desiredPowerKw) : 0;
    const bDiff = desiredPowerKw !== null ? Math.abs(bPower - desiredPowerKw) : 0;

    switch (rankingCriterion) {
      case "price":
        if (aPrice !== bPrice) return aPrice - bPrice;
        if (aDiff !== bDiff) return aDiff - bDiff;
        return b.score - a.score;
      case "quiet":
        if (a.item.inverter !== b.item.inverter) return a.item.inverter ? -1 : 1;
        if (aWeight !== bWeight) return aWeight - bWeight;
        if (aPrice !== bPrice) return aPrice - bPrice;
        return b.score - a.score;
      case "reserve":
        if (aPower !== bPower) return bPower - aPower;
        if (a.item.avr !== b.item.avr) return a.item.avr ? -1 : 1;
        return aPrice - bPrice;
      case "reliability": {
        const aReliability = getReliabilityWeight(a.item) + (a.item.inverter ? 3 : 0) + (a.item.avr ? 2 : 0);
        const bReliability = getReliabilityWeight(b.item) + (b.item.inverter ? 3 : 0) + (b.item.avr ? 2 : 0);
        if (aReliability !== bReliability) return bReliability - aReliability;
        if (aDiff !== bDiff) return aDiff - bDiff;
        if (aPrice !== bPrice) return aPrice - bPrice;
        return b.score - a.score;
      }
      case "more_options":
      case "default":
      default:
        if (b.score !== a.score) return b.score - a.score;
        if (aPrice !== bPrice) return aPrice - bPrice;
        return aDiff - bDiff;
    }
  });
}

function buildGeneratorShortlistFromPool(
  candidatePool: SearchCandidate[],
  criteria: SearchCriteria,
  rankingCriterion: RankingCriterion,
  shortlistStrategy: ShortlistStrategy | null,
): SearchCandidate[] {
  if (!candidatePool.length) {
    return [];
  }

  const compactCount = Math.min(5, candidatePool.length);
  const expandedCount = Math.min(12, candidatePool.length);

  const pushUnique = (buffer: SearchCandidate[], next: SearchCandidate | undefined): void => {
    if (!next) return;
    if (buffer.some((candidate) => candidate.item.id === next.item.id)) return;
    buffer.push(next);
  };

  if (rankingCriterion === "price") {
    return sortGeneratorPoolByCriterion(candidatePool, criteria, "price").slice(0, compactCount);
  }

  if (rankingCriterion === "quiet") {
    return sortGeneratorPoolByCriterion(candidatePool, criteria, "quiet").slice(0, compactCount);
  }

  if (rankingCriterion === "reserve" || rankingCriterion === "reliability") {
    const ranked = sortGeneratorPoolByCriterion(candidatePool, criteria, rankingCriterion).slice(0, compactCount);
    return sortCandidatesByPrice(ranked);
  }

  if (rankingCriterion === "more_options" || shortlistStrategy === "rebuild_shortlist_from_catalog") {
    const diversePool = sortGeneratorPoolByCriterion(candidatePool, criteria, "default").slice(0, candidatePool.length);
    return sortCandidatesByPrice(diversePool).slice(0, Math.min(expandedCount, diversePool.length));
  }

  const byDefault = sortGeneratorPoolByCriterion(candidatePool, criteria, "default");
  const byPrice = sortGeneratorPoolByCriterion(candidatePool, criteria, "price");
  const byQuiet = sortGeneratorPoolByCriterion(candidatePool, criteria, "quiet");
  const byReserve = sortGeneratorPoolByCriterion(candidatePool, criteria, "reserve");
  const shortlist: SearchCandidate[] = [];
  const shouldInjectReserveAnchor =
    criteria.preferPremium === true || criteria.needsAutostart === true || criteria.applications.includes("rezerv");
  const quietAnchor = pickBalancedGeneratorAnchor(byQuiet, criteria, "quiet");
  const reserveAnchor = pickBalancedGeneratorAnchor(byReserve, criteria, "reserve");

  pushUnique(shortlist, byDefault[0]);
  pushUnique(shortlist, byPrice[0]);

  if (shouldInjectReserveAnchor) {
    pushUnique(shortlist, reserveAnchor);
  } else if (isDomesticGeneratorScenario(criteria)) {
    pushUnique(shortlist, quietAnchor);
  }

  for (const candidate of byDefault) {
    pushUnique(shortlist, candidate);
    if (shortlist.length >= compactCount) {
      break;
    }
  }

  return shortlist.slice(0, Math.min(compactCount, shortlist.length));
}

function buildAssumptionNotesForSearch(criteria: SearchCriteria): string[] {
  const notes: string[] = [...(criteria.applianceKnowledgeNotes || [])];
  const hasPump = criteria.applianceSummary.some((entry) => normalizeText(entry).includes("nasos"));

  if (hasPump && criteria.pumpDetailsConfirmed === false) {
    notes.push(
      "Так как модель насоса не известна, расчёт сейчас держу по среднему бытовому насосу около 0.8 кВт с пусковым пиком до 2.2 кВт.",
    );
  }

  return notes;
}

function recommendOrClarifyWithStrategy(
  category: ChatCategory,
  criteria: SearchCriteria,
  items: SearchCandidate[],
  query: string,
  shortlistStrategy: ShortlistStrategy | null,
  askedFieldKeys: string[] = [],
): SearchResult {
  const base = recommendOrClarify(category, criteria, items, query, askedFieldKeys);
  const rankingCriterion = detectRankingCriterionForSearch(query, criteria) || "default";
  const candidatePool = buildExpandedCandidatePool(items, category);
  const shortlist =
    category === "generator"
      ? buildGeneratorShortlistFromPool(candidatePool, criteria, rankingCriterion, shortlistStrategy)
      : sortCandidatesByPrice(candidatePool).slice(0, Math.min(4, candidatePool.length));

  base.candidatePool = candidatePool;
  base.closestItems = candidatePool.slice(0, 5);
  base.shortlistStrategy = shortlistStrategy;
  base.rankingCriterion = rankingCriterion;
  base.assumptionNotes = buildAssumptionNotesForSearch(criteria);

  if (base.status === "recommend") {
    base.items = shortlist;
  }

  if (base.status === "clarify" && base.askedFieldKey === "generator_priority") {
    base.status = shortlist.length ? "recommend" : "no_match";
    base.items = shortlist;
    base.askedFieldKey = null;
    base.nextQuestion = null;
  }

  return base;
}

export function searchCatalog({
  category,
  criteria,
  query,
  session,
  store = catalogStore,
  candidatePool,
  rankingCriterion,
  shortlistStrategy = "initial",
}: SearchContext): SearchResult {
  const askedFieldKeys = session.categories[category]?.askedFieldKeys ?? [];

  if (candidatePool?.length) {
    return recommendOrClarifyWithStrategy(
      category,
      criteria,
      candidatePool,
      query,
      rankingCriterion === "more_options" ? "rebuild_shortlist_from_catalog" : shortlistStrategy,
      askedFieldKeys,
    );
  }

  const pool = categoryPool(store, category);
  const queryTokens = tokenize(query);
  const seen = new Set(session.seenItemIds);
  const scored: SearchCandidate[] = [];

  for (const item of pool) {
    const candidate =
      category === "generator"
        ? scoreGenerators(item, criteria, queryTokens)
        : category === "plate"
          ? scorePlates(item, criteria, queryTokens)
          : category === "cutter"
            ? scoreCutters(item, criteria, queryTokens)
            : category === "rammer"
              ? scoreRammers(item, criteria, queryTokens)
              : category === "rebar"
                ? scoreRebar(item, criteria, queryTokens)
                : category === "spare_parts"
                  ? scoreSpareParts(item, criteria, queryTokens)
                : scoreGeneric(item, criteria, queryTokens);

    if (!candidate) continue;
    if (seen.has(candidate.item.id)) candidate.score -= 4;
    scored.push(candidate);
  }

  const sorted = dedupeByName(scored)
    .sort((a, b) => b.score - a.score)
    .filter((candidate) => candidate.score > 0);

  return recommendOrClarifyWithStrategy(
    category,
    criteria,
    sorted,
    query,
    rankingCriterion === "more_options" ? "rebuild_shortlist_from_catalog" : shortlistStrategy,
    askedFieldKeys,
  );
}
