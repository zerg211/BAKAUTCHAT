import { includesAny, normalizeText } from "./text.js";
import type {
  AssistantDomain,
  AssistantIntent,
  ChatCategory,
  ChatIntent,
  ConversationStage,
  NextBestAction,
  PromptName,
  ReplyContext,
  RouterDecision,
  SearchCriteria,
  SearchResult,
  SessionData,
  TopicScope,
} from "./types.js";

type BuildRouterDecisionInput = {
  category: ChatCategory;
  intent: ChatIntent;
  topicScope: TopicScope;
  query: string;
  criteria: SearchCriteria;
  session: SessionData;
  result?: SearchResult;
};

function mapDomain(category: ChatCategory, intent: ChatIntent): AssistantDomain {
  if ((intent === "pricing" || intent === "availability") && category === "general") {
    return "availability_price";
  }

  switch (category) {
    case "generator":
      return "generators";
    case "plate":
    case "rammer":
      return "compaction_equipment";
    case "cutter":
    case "diamond":
      return "cutting_equipment";
    case "spare_parts":
      return "spare_parts";
    case "rebar":
      return "general_fallback";
    default:
      return "general_fallback";
  }
}

function mapIntent(intent: ChatIntent, category: ChatCategory, query: string): AssistantIntent {
  const normalized = normalizeText(query);

  switch (intent) {
    case "greeting":
      return "greeting";
    case "pricing":
      return "price_request";
    case "availability":
      return "availability_request";
    case "comparison":
      return "comparison";
    case "contact_request":
      return "contact_request";
    case "consultation":
      if (
        category === "spare_parts" &&
        includesAny(normalized, ["sovmestim", "podhodit", "dlya kakih model", "dlya kakogo oborudovaniya"])
      ) {
        return "compatibility_check";
      }
      if (
        category === "generator" &&
        includesAny(normalized, [
          "podoydet",
          "sovmestim",
          "dlya kotla",
          "kotel",
          "avr",
          "invertorn",
          "220",
          "380",
        ])
      ) {
        return "compatibility_check";
      }
      return "technical_question";
    case "product_search":
    case "refine_search":
      return "selection";
    default:
      return "fallback";
  }
}

function hasGeneratorObject(criteria: SearchCriteria): boolean {
  return criteria.applications.some((value) => ["dom", "garazh", "rezerv", "stroyka", "vyezd", "magazin"].includes(value));
}

function hasGeneratorStartingLoads(criteria: SearchCriteria): boolean {
  const joined = criteria.applianceSummary.join(" ");
  return includesAny(normalizeText(joined), ["nasos", "holodil", "kompressor", "skvazhin", "mikrovoln"]);
}

function hasQualificationSignals(domain: AssistantDomain, criteria: SearchCriteria): boolean {
  switch (domain) {
    case "generators":
      return (
        hasGeneratorObject(criteria) ||
        criteria.applianceSummary.length > 0 ||
        criteria.voltageConfirmed === true ||
        criteria.simultaneousLoadConfirmed !== null ||
        criteria.estimatedPeakKw !== null
      );
    case "compaction_equipment":
      return (
        criteria.surfaces.length > 0 ||
        criteria.applications.length > 0 ||
        criteria.targetWeightKg !== null ||
        criteria.needsReversible === true ||
        criteria.wantsStraightPlate === true
      );
    case "cutting_equipment":
      return (
        criteria.materials.length > 0 ||
        criteria.targetDiameterMm !== null ||
        criteria.targetDepthMm !== null ||
        criteria.wantsHandheld === true ||
        criteria.wantsFloorSaw === true
      );
    case "spare_parts":
      return (
        criteria.partNumbers.length > 0 ||
        criteria.equipmentModels.length > 0 ||
        criteria.partDescriptionHints.length > 0 ||
        criteria.brands.length > 0
      );
    default:
      return criteria.brands.length > 0 || criteria.materials.length > 0 || criteria.applications.length > 0;
  }
}

function buildExtractedFacts(
  category: ChatCategory,
  assistantIntent: AssistantIntent,
  criteria: SearchCriteria,
  result: SearchResult | undefined,
  session: SessionData,
): Record<string, unknown> {
  const extracted: Record<string, unknown> = {
    category,
    assistant_intent: assistantIntent,
  };

  if (category === "generator") {
    extracted.object_type = hasGeneratorObject(criteria) ? criteria.applications[0] : null;
    extracted.usage_mode = criteria.applications.includes("rezerv")
      ? "backup_power"
      : criteria.applications.includes("stroyka")
        ? "construction"
        : criteria.applications.includes("magazin")
          ? "commercial_use"
          : hasGeneratorObject(criteria)
            ? "domestic_use"
            : null;
    extracted.voltage = criteria.voltage;
    extracted.voltage_confirmed = criteria.voltageConfirmed === true;
    extracted.required_devices = criteria.applianceSummary;
    extracted.has_starting_loads = hasGeneratorStartingLoads(criteria);
    extracted.simultaneous_load_confirmed = criteria.simultaneousLoadConfirmed;
    extracted.autostart_needed = criteria.needsAutostart;
    extracted.noise_importance = criteria.needsQuiet;
    extracted.usb_required = criteria.needsUsbOutput;
    extracted.fuel_preference = criteria.fuels;
    extracted.estimated_running_kw = criteria.estimatedRunningKw;
    extracted.estimated_peak_kw = criteria.estimatedPeakKw;
    extracted.recommended_power_kw = criteria.recommendedPowerKw;
  } else {
    extracted.applications = criteria.applications;
    extracted.materials = criteria.materials;
    extracted.surfaces = criteria.surfaces;
    extracted.brands = criteria.brands;
    extracted.target_weight_kg = criteria.targetWeightKg;
    extracted.target_diameter_mm = criteria.targetDiameterMm;
    extracted.target_depth_mm = criteria.targetDepthMm;
  }

  if (category === "spare_parts") {
    extracted.part_numbers = criteria.partNumbers;
    extracted.equipment_models = criteria.equipmentModels;
    extracted.part_description_hints = criteria.partDescriptionHints;
    extracted.compatibility_requested = criteria.compatibilityRequested === true;
  }

  extracted.last_recommended_count =
    result?.items.length ||
    session.categories[category]?.currentShortlist.length ||
    session.categories[category]?.lastRecommendedIds.length ||
    0;

  return extracted;
}

function buildMissingFacts(
  domain: AssistantDomain,
  assistantIntent: AssistantIntent,
  criteria: SearchCriteria,
  result: SearchResult | undefined,
): string[] {
  const missing: string[] = [];

  if (domain !== "generators") {
    if (domain === "spare_parts") {
      if (!criteria.partNumbers.length && !criteria.equipmentModels.length && !criteria.partDescriptionHints.length) {
        missing.push("part_identifier");
      }

      if (assistantIntent === "compatibility_check" && !criteria.equipmentModels.length) {
        missing.push("equipment_model");
      }

      if (result?.status === "clarify" && result.askedFieldKey && !missing.includes(result.askedFieldKey)) {
        missing.push(result.askedFieldKey);
      }

      return missing;
    }

    if (result?.status === "clarify" && result.askedFieldKey) {
      missing.push(result.askedFieldKey);
    }
    return missing;
  }

  const needsQualification =
    assistantIntent === "selection" ||
    assistantIntent === "compatibility_check" ||
    assistantIntent === "technical_question";

  if (!needsQualification) {
    return missing;
  }

  if (!hasGeneratorObject(criteria)) {
    missing.push("object_type");
  }

  if (!criteria.applianceSummary.length) {
    missing.push("required_devices");
  }

  if (
    criteria.applianceSummary.some((entry) => normalizeText(entry).includes("nasos")) &&
    criteria.pumpDetailsConfirmed === null
  ) {
    missing.push("pump_details");
  }

  if (criteria.voltageConfirmed !== true) {
    missing.push("voltage");
  }

  if (criteria.applianceSummary.length > 0 && criteria.simultaneousLoadConfirmed === null) {
    missing.push("simultaneous_load");
  }

  if (criteria.applications.includes("rezerv") && criteria.needsAutostart === null) {
    missing.push("autostart_needed");
  }

  if ((result?.status === "recommend" || result?.status === "no_match") && criteria.needsQuiet === null) {
    missing.push("noise_importance");
  }

  if ((result?.status === "recommend" || result?.status === "no_match") && criteria.budgetMax === null) {
    missing.push("budget");
  }

  return missing;
}

function determineStage(
  domain: AssistantDomain,
  assistantIntent: AssistantIntent,
  nextBestAction: NextBestAction,
  result: SearchResult | undefined,
  criteria: SearchCriteria,
  missingFacts: string[],
  session: SessionData,
): ConversationStage {
  if (assistantIntent === "greeting") {
    return "greeting";
  }

  if (assistantIntent === "contact_request" || nextBestAction === "move_to_deal_step") {
    return "closing_next_step";
  }

  if (assistantIntent === "comparison" || assistantIntent === "technical_question" || assistantIntent === "compatibility_check") {
    if ((session.structured?.stage || "discovery") === "recommendation") {
      return "objection_handling";
    }

    return result?.status === "recommend"
      ? "recommendation"
      : hasQualificationSignals(domain, criteria) || missingFacts.length > 0
        ? "qualification"
        : "discovery";
  }

  if (result?.status === "recommend") {
    return "recommendation";
  }

  if (result?.status === "clarify") {
    return hasQualificationSignals(domain, criteria) || missingFacts.length > 0 ? "qualification" : "discovery";
  }

  if (nextBestAction === "fallback_response") {
    return "fallback";
  }

  return "qualification";
}

function selectDomainPrompt(domain: AssistantDomain): PromptName {
  switch (domain) {
    case "generators":
      return "generators";
    case "compaction_equipment":
      return "compaction";
    case "spare_parts":
      return "spare_parts";
    default:
      return "fallback";
  }
}

export function selectStagePrompt(domain: AssistantDomain, stage: ConversationStage): PromptName {
  if (domain !== "generators") {
    return selectDomainPrompt(domain);
  }

  switch (stage) {
    case "discovery":
      return "generators_discovery";
    case "qualification":
      return "generators_qualification";
    case "recommendation":
      return "generators_recommendation";
    case "objection_handling":
      return "generators_objection";
    case "closing_next_step":
      return "generators_closing";
    default:
      return "generators";
  }
}

export function buildActivePrompts(
  domain: AssistantDomain,
  selectedPrompt: PromptName,
  nextBestAction: NextBestAction,
): PromptName[] {
  const prompts: PromptName[] = ["base_assistant", "router"];
  const domainPrompt = selectDomainPrompt(domain);

  if (!prompts.includes(domainPrompt)) {
    prompts.push(domainPrompt);
  }

  if (!prompts.includes(selectedPrompt)) {
    prompts.push(selectedPrompt);
  }

  if (nextBestAction === "fallback_response" || nextBestAction === "clarify_uncertainty") {
    prompts.push("fallback");
  }

  return [...new Set(prompts)];
}

function determineNextBestAction(
  assistantIntent: AssistantIntent,
  topicScope: TopicScope,
  result: SearchResult | undefined,
): NextBestAction {
  if (topicScope === "offtopic") {
    return "fallback_response";
  }

  if (assistantIntent === "contact_request") {
    return "move_to_deal_step";
  }

  if (assistantIntent === "comparison" || assistantIntent === "technical_question" || assistantIntent === "compatibility_check") {
    return "answer_with_context";
  }

  if (assistantIntent === "greeting") {
    return "ask_followup_questions";
  }

  if (result?.status === "clarify") {
    return "ask_followup_questions";
  }

  if (result?.status === "recommend") {
    return "recommend_options";
  }

  if (result?.status === "no_match") {
    return "clarify_uncertainty";
  }

  return "fallback_response";
}


function buildUncertaintyFlags(
  topicScope: TopicScope,
  missingFacts: string[],
  result: SearchResult | undefined,
  criteria: SearchCriteria,
): string[] {
  const flags: string[] = [];

  if (topicScope === "offtopic") {
    flags.push("offtopic_request");
  }

  for (const fact of missingFacts) {
    flags.push(`missing_${fact}`);
  }

  if (result?.status === "no_match") {
    flags.push("no_exact_match");
  }

  if (criteria.needsUsbOutput === true && result?.status !== "recommend") {
    flags.push("usb_not_verified");
  }

  return flags;
}

function buildConversationSummary(
  domain: AssistantDomain,
  stage: ConversationStage,
  extractedFacts: Record<string, unknown>,
  missingFacts: string[],
  nextBestAction: NextBestAction,
  result: SearchResult | undefined,
): string {
  const factParts: string[] = [];

  const objectType = extractedFacts.object_type;
  if (typeof objectType === "string" && objectType) {
    factParts.push(`объект: ${objectType}`);
  }

  const usageMode = extractedFacts.usage_mode;
  if (typeof usageMode === "string" && usageMode) {
    factParts.push(`режим: ${usageMode}`);
  }

  const requiredDevices = extractedFacts.required_devices;
  if (Array.isArray(requiredDevices) && requiredDevices.length) {
    factParts.push(`нагрузка: ${requiredDevices.slice(0, 4).join(", ")}`);
  }

  const running = extractedFacts.estimated_running_kw;
  const peak = extractedFacts.estimated_peak_kw;
  if (typeof running === "number") {
    factParts.push(`рабочая нагрузка около ${running} кВт`);
  }
  if (typeof peak === "number") {
    factParts.push(`пусковой пик около ${peak} кВт`);
  }

  const summaryStart = factParts.length
    ? `Диалог в домене ${domain}, стадия ${stage}. Уже известно: ${factParts.join("; ")}.`
    : `Диалог в домене ${domain}, стадия ${stage}.`;

  const recommendationPart =
    result?.status === "recommend" && result.items.length
      ? ` Сейчас можно показывать ${result.items.length} подобранных варианта.`
      : "";

  const missingPart = missingFacts.length
    ? ` Не хватает: ${missingFacts.join(", ")}.`
    : "";

  const actionPart = ` Следующий лучший шаг: ${nextBestAction}.`;

  return `${summaryStart}${recommendationPart}${missingPart}${actionPart}`.trim();
}

export function buildRouterDecision(input: BuildRouterDecisionInput): RouterDecision {
  const domain = mapDomain(input.category, input.intent);
  const assistantIntent = mapIntent(input.intent, input.category, input.query);
  const nextBestAction = determineNextBestAction(assistantIntent, input.topicScope, input.result);
  const extractedFacts = buildExtractedFacts(
    input.category,
    assistantIntent,
    input.criteria,
    input.result,
    input.session,
  );
  const missingFacts = buildMissingFacts(domain, assistantIntent, input.criteria, input.result);
  const stage = determineStage(
    domain,
    assistantIntent,
    nextBestAction,
    input.result,
    input.criteria,
    missingFacts,
    input.session,
  );
  const selectedPrompt = selectStagePrompt(domain, stage);
  const activePrompts = buildActivePrompts(domain, selectedPrompt, nextBestAction);
  const uncertaintyFlags = buildUncertaintyFlags(
    input.topicScope,
    missingFacts,
    input.result,
    input.criteria,
  );
  const conversationSummary = buildConversationSummary(
    domain,
    stage,
    extractedFacts,
    missingFacts,
    nextBestAction,
    input.result,
  );

  return {
    domain,
    intent: assistantIntent,
    stage,
    extractedFacts,
    missingFacts,
    conversationSummary,
    uncertaintyFlags,
    nextBestAction,
    selectedPrompt,
    activePrompts,
  };
}

export function buildStructuredStateFromReplyContext(context: ReplyContext): RouterDecision {
  return buildRouterDecision({
    category: context.category,
    intent: context.intent,
    topicScope: context.topicScope,
    query: context.query,
    criteria: context.criteria,
    session: context.session,
    result: context.result,
  });
}
