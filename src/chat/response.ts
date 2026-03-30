import OpenAI from "openai";
import { companyKnowledge } from "../../data/companyKnowledge.js";
import { buildLlmContextPacket, buildPolishContextPacket } from "./contextBuilder.js";
import { getPrompt } from "./promptManager.js";
import { buildGeneratorFormatComparisonReply } from "./generatorConsultationReplies.js";
import { CATEGORY_GUIDES } from "./guides.js";
import { runPostResponseQualityChecks } from "./quality.js";
import { buildStructuredStateFromReplyContext, selectStagePrompt, buildActivePrompts } from "./router.js";
import type {
  ChatCategory,
  ReplyContext,
  SearchCandidate,
  SearchCriteria,
  SessionData,
  StructuredConversationState,
} from "./types.js";
import { includesAny, normalizeText, toPrettyPrice } from "./text.js";

const ROUTER_LLM_MODEL = "gpt-5.4-mini";

function extractFirstJsonObject(text: string): string | null {
  const match = text.match(/\{[\s\S]*\}/);
  return match ? match[0] : null;
}

function parseRouterDecision(outputText: string): Partial<StructuredConversationState> | null {
  const rawJson = extractFirstJsonObject(outputText);
  if (!rawJson) {
    return null;
  }

  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    const decision: Partial<StructuredConversationState> = {};

    if (typeof parsed.domain === "string") decision.domain = parsed.domain as StructuredConversationState["domain"];
    if (typeof parsed.intent === "string") decision.intent = parsed.intent as StructuredConversationState["intent"];
    if (typeof parsed.stage === "string") decision.stage = parsed.stage as StructuredConversationState["stage"];
    if (typeof parsed.selected_prompt === "string") decision.selectedPrompt = parsed.selected_prompt as StructuredConversationState["selectedPrompt"];
    if (typeof parsed.next_best_action === "string") decision.nextBestAction = parsed.next_best_action as StructuredConversationState["nextBestAction"];
    if (typeof parsed.conversationSummary === "string") decision.conversationSummary = parsed.conversationSummary;
    if (Array.isArray(parsed.missing_facts)) decision.missingFacts = parsed.missing_facts.filter((item) => typeof item === "string") as string[];
    if (Array.isArray(parsed.uncertainty_flags)) decision.uncertaintyFlags = parsed.uncertainty_flags.filter((item) => typeof item === "string") as string[];
    if (typeof parsed.extracted_facts === "object" && parsed.extracted_facts !== null) {
      decision.extractedFacts = parsed.extracted_facts as Record<string, unknown>;
    }

    return decision;
  } catch {
    return null;
  }
}

function tokenizeForRepeat(text: string): string[] {
  return normalizeText(text)
    .replace(/[^a-z0-9а-яё\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function computeRepeatSimilarity(a: string, b: string): number {
  const aWords = new Set(tokenizeForRepeat(a));
  const bWords = new Set(tokenizeForRepeat(b));
  if (aWords.size === 0 || bWords.size === 0) {
    return 0;
  }

  const intersection = [...aWords].filter((word) => bWords.has(word)).length;
  return intersection / Math.min(aWords.size, bWords.size);
}

function hasRecentRepeatedUserRequest(context: ReplyContext): boolean {
  const normalizedQuery = normalizeText(context.query);
  const recentUserMessages = context.session.history
    .slice(-12)
    .filter((entry) => entry.role === "user")
    .map((entry) => normalizeText(entry.content));

  return recentUserMessages.some((message) => {
    if (message === normalizedQuery) {
      return true;
    }
    return computeRepeatSimilarity(message, normalizedQuery) >= 0.55;
  });
}

function overrideStructuredStateForRepeatedRequest(
  context: ReplyContext,
  state: StructuredConversationState,
): StructuredConversationState {
  if (!hasRecentRepeatedUserRequest(context) || state.domain !== "generators") {
    return state;
  }

  if (["discovery", "qualification"].includes(state.stage)) {
    const newState: StructuredConversationState = {
      ...state,
      stage: "objection_handling",
      nextBestAction: "answer_with_context",
      selectedPrompt: selectStagePrompt(state.domain, "objection_handling"),
      activePrompts: buildActivePrompts(state.domain, selectStagePrompt(state.domain, "objection_handling"), "answer_with_context"),
    };
    return newState;
  }

  return state;
}

function applyLlmRouterDecision(
  localState: StructuredConversationState,
  llmDecision: Partial<StructuredConversationState>,
): StructuredConversationState {
  const merged: StructuredConversationState = {
    ...localState,
    ...llmDecision,
    extractedFacts: {
      ...localState.extractedFacts,
      ...(llmDecision.extractedFacts || {}),
    },
    missingFacts:
      llmDecision.missingFacts && llmDecision.missingFacts.length > 0
        ? llmDecision.missingFacts
        : localState.missingFacts,
    uncertaintyFlags:
      llmDecision.uncertaintyFlags && llmDecision.uncertaintyFlags.length > 0
        ? llmDecision.uncertaintyFlags
        : localState.uncertaintyFlags,
    conversationSummary: llmDecision.conversationSummary || localState.conversationSummary,
    selectedPrompt: llmDecision.selectedPrompt || localState.selectedPrompt,
    activePrompts: localState.activePrompts,
  };

  merged.selectedPrompt = selectStagePrompt(merged.domain, merged.stage);
  merged.activePrompts = buildActivePrompts(merged.domain, merged.selectedPrompt, merged.nextBestAction);

  return merged;
}

async function runLlmRouter(
  client: OpenAI,
  context: ReplyContext,
  localState: StructuredConversationState,
): Promise<StructuredConversationState | null> {
  const routerPrompt = getPrompt("router");
  const userContent = [
    `Current user message: ${context.query}`,
    `Current domain: ${localState.domain}`,
    `Current intent: ${localState.intent}`,
    `Current stage: ${localState.stage}`,
    `Current extracted facts: ${JSON.stringify(localState.extractedFacts)}`,
    `Current missing facts: ${localState.missingFacts.join(", ") || "none"}`,
    `Conversation summary: ${localState.conversationSummary || "none"}`,
    `Topic scope: ${context.topicScope}`,
    `Repeated recent user request: ${hasRecentRepeatedUserRequest(context) ? "yes" : "no"}`,
    "Если запрос повторяется, подумай о смене стратегии: прямой ответ или уточнение лучше, чем повторный shortlist или список моделей.",
    "Если хочешь, скорректируй domain/intent/stage/extracted_facts/missing_facts/next_best_action.",
  ].join("\n\n");

  const response = await client.responses.create({
    model: ROUTER_LLM_MODEL,
    input: [
      {
        role: "system",
        content: routerPrompt,
      },
      {
        role: "user",
        content: userContent,
      },
    ],
  });

  const outputText = response.output_text || "";
  const llmDecision = parseRouterDecision(outputText);
  if (!llmDecision) {
    return null;
  }

  return applyLlmRouterDecision(localState, llmDecision);
}

function isLikelyGeneratorTechnicalQuestion(context: ReplyContext): boolean {
  const normalized = normalizeText(context.query);
  if (context.category !== "generator") return false;

  return includesAny(normalized, [
    "rashod",
    "skolko",
    "kakoy rashod",
    "kakiy rashod",
    "rashod u",
    "rashod generatora",
    "topliva",
    "napryazhenie",
    "odnofaz",
    "trehfaz",
    "fazy",
    "avtostart",
    "shum",
    "pusk",
    "avr",
    "invertor",
    "invertorn",
    "kompress",
    "nasos",
    "holodilnik",
  ]);
}

function shouldUseLlmAsPrimary(context: ReplyContext): boolean {
  const normalized = normalizeText(context.query);

  if (context.topicScope === "offtopic") {
    return false;
  }

  if (
    context.category === "generator" &&
    includesAny(normalized, [
      "pochemu invert",
      "zachem invert",
      "pochemu imenno invert",
      "invertorn",
      "invertor",
      "obychnyy benzinovyy",
      "bez invertora",
    ])
  ) {
    return false;
  }

  if (context.category === "generator" && includesAny(normalized, ["pochemu", "predlaga", "esli raboch"]) && includesAny(normalized, ["kvt", "kw"])) {
    return false;
  }

  if (context.intent === "company_info" || context.intent === "consultation" || context.intent === "comparison") {
    return true;
  }

  if (isLikelyGeneratorTechnicalQuestion(context)) {
    return true;
  }

  if (context.category === "general" && context.topicScope === "adjacent") {
    return true;
  }

  return false;
}

function pickTurnVariant<T>(session: SessionData, options: T[]): T {
  return options[session.turn % options.length];
}

function formatItem(candidate: SearchCandidate): string {
  const item = candidate.item;
  const facts: string[] = [];

  if (item.brand) facts.push(item.brand);
  if (item.powerKw !== null) facts.push(`${item.powerKw} кВт`);
  if (item.weightKg !== null) facts.push(`${item.weightKg} кг`);
  if (item.fuel) facts.push(item.fuel);
  if (item.inCanopy) facts.push("в кожухе");
  if (item.inContainer) facts.push("в контейнере");
  if (item.phases) facts.push(item.phases === 3 ? "3 фазы" : "1 фаза");

  const price = toPrettyPrice(item.priceValue, item.priceText);
  if (price) facts.push(price);

  const reason = candidate.reasons[0] ? ` Плюс по вашему запросу: ${candidate.reasons[0]}.` : "";
  return `${item.name}${facts.length ? ` — ${facts.join(", ")}.` : "."}${reason}\n${item.url}`;
}

function buildGreetingReply(): string {
  return "Здравствуйте! Помогу с подбором техники БАКАУТ и без лишней переписки быстро переведу задачу в конкретные модели. Напишите, что именно хотите сделать или что должно работать от оборудования.";
}

function buildThanksReply(): string {
  return "Пожалуйста. Если хотите, следующим сообщением добьем выбор до одной-двух моделей под ваш бюджет и задачу.";
}

function buildCompanyReply(): string {
  return [
    "БАКАУТ работает не только с Wacker Neuson. На сайте есть генераторы, виброплиты, вибротрамбовки, резчики, алмазный инструмент, станки по арматуре и другие позиции.",
    "Если скажете задачу, я сразу переведу разговор в нужную категорию и предложу реальные модели из каталога без выдуманных товаров.",
  ].join("\n\n");
}

function buildOffTopicReply(session: SessionData): string {
  return pickTurnVariant(session, [
    "С таким вопросом лучше не буду уводить вас в сторону. Я здесь именно по технике, инструменту и комплектующим БАКАУТ: генераторы, виброплиты, резчики, бензоинструмент и смежные вопросы по эксплуатации.",
    "Давайте верну разговор в полезное русло. Могу помочь по подбору техники БАКАУТ, по расходникам, маслам, нагрузке для генератора, применению оборудования и сравнению моделей.",
  ]);
}

function buildGeneralAdjacentFallback(query: string): string {
  return [
    `Понял вопрос: "${query.trim()}".`,
    "Если он связан с подбором техники, потреблением нагрузки, маслом, топливом, работой генератора или эксплуатацией оборудования, помогу по существу.",
    "Можете написать задачу в одном сообщении, и я сразу переведу ее в конкретный подбор без долгого допроса.",
  ].join("\n\n");
}

function buildGeneratorTechFallback(query: string): string | null {
  const normalized = normalizeText(query);

  if (normalized.includes("lampoch")) {
    return [
      "Если ориентироваться по бытовому сценарию, обычная LED-лампа чаще всего потребляет примерно 8-15 Вт. Старая лампа накаливания обычно была в диапазоне 60-100 Вт.",
      "Для генератора это маленькая нагрузка, поэтому здесь важнее суммарное потребление всех приборов и особенно пуск насоса или холодильника.",
      "Если хотите, я сразу помогу посчитать общую нагрузку по вашему списку приборов.",
    ].join("\n\n");
  }

  if (normalized.includes("nasos")) {
    return [
      "У насоса ключевой момент не только в рабочем потреблении, а в пусковом токе. На старте ему обычно нужно заметно больше, чем в обычной работе.",
      "Поэтому генератор под насос лучше не брать впритык, даже если по паспорту сам насос выглядит не очень мощным.",
      "Если знаете мощность или тип насоса, я быстро прикину разумный запас без лишнего перебора.",
    ].join("\n\n");
  }

  if (normalized.includes("holodilnik")) {
    return [
      "У холодильника рабочее потребление обычно умеренное, но при запуске компрессора бывает заметный скачок.",
      "Из-за этого генератор считают не только по ваттам в обычной работе, а с запасом на старт компрессора.",
      "Если скажете класс или модель холодильника, я прикину диапазон точнее.",
    ].join("\n\n");
  }

  if (normalized.includes("maslo")) {
    return [
      "По бензогенератору масло лучше смотреть по инструкции конкретного двигателя, но для бытовых четырехтактных моделей чаще всего ориентируются на 10W-30 или 10W-40 в зависимости от сезона и условий.",
      "Самое безопасное решение — не угадывать вслепую, а сверить допуск из инструкции именно к вашей модели двигателя.",
      "Если дадите модель генератора, я подскажу, что лучше проверить в карточке и паспорте в первую очередь.",
    ].join("\n\n");
  }

  return null;
}

function normalizeApplianceLabel(raw: string): string | null {
  const label = raw.trim().toLowerCase();

  if (!label) return null;
  if (label.includes("насос")) return "насос";
  if (label.includes("холодиль")) return "холодильник";
  if (label.includes("освещ") || label.includes("ламп")) return "свет";
  if (label.includes("микровол")) return "микроволновка";
  if (label.includes("чайник")) return "чайник";
  if (label.includes("котел")) return "котел";
  if (label.includes("роутер") || label.includes("интернет")) return "роутер";
  if (label.includes("телефон") || label.includes("usb")) return "usb-зарядка";
  if (label.includes("ноутбук")) return "ноутбук";
  if (label.includes("телевизор")) return "телевизор";

  return null;
}

function joinHumanList(parts: string[]): string {
  if (parts.length <= 1) {
    return parts[0] || "";
  }

  if (parts.length === 2) {
    return `${parts[0]} и ${parts[1]}`;
  }

  return `${parts.slice(0, -1).join(", ")} и ${parts[parts.length - 1]}`;
}

function capitalizeFirst(text: string): string {
  if (!text) return text;
  return `${text[0]!.toUpperCase()}${text.slice(1)}`;
}

function buildGeneratorNeedsPhrase(criteria: SearchCriteria): string | null {
  const labels = criteria.applianceSummary
    .map((entry) => entry.split(":")[0]?.trim() || "")
    .map(normalizeApplianceLabel)
    .filter(Boolean) as string[];
  const uniqueLabels = [...new Set(labels)].slice(0, 4);

  if (!uniqueLabels.length) {
    return null;
  }

  return joinHumanList(uniqueLabels);
}

function buildNeedContextPhrase(criteria: SearchCriteria): string | null {
  const needsPhrase = buildGeneratorNeedsPhrase(criteria);
  return needsPhrase ? `под ${needsPhrase}` : null;
}

function buildScenarioContext(criteria: SearchCriteria): string {
  if (criteria.applications.includes("garazh")) return "для гаража";
  if (criteria.applications.includes("rezerv")) return "как резерв для дома";
  if (criteria.applications.includes("dom")) return "для дачи и дома";
  if (criteria.applications.includes("stroyka")) return "для стройки";
  return "под ваш сценарий";
}

function buildGeneratorPowerObjectionReply(context: ReplyContext): string | null {
  const normalized = normalizeText(context.query);
  const asksForPowerDirection =
    [...normalized.matchAll(/(\d+(?:[.,]\d+)?)\s*(?:kvt|kw|vt|w)/g)].length >= 2 &&
    includesAny(normalized, ["v kakuyu storonu smotret", "hvatit za glaza", "slabuyu model", "potom pozhalet"]);
  const asksAboutTightSizing =
    includesAny(normalized, [
      "vprityk",
      "lishniy zapas",
      "pochemu vy ne soglasny",
      "pochemu ne soglasny",
      "obyasnite logiku",
    ]) && includesAny(normalized, ["pochemu", "ne soglasny", "obyasnite", "logik"]);

  if (
    (!includesAny(normalized, ["pochemu", "predlaga", "slishkom slab", "malo", "esli raboch"]) ||
      !includesAny(normalized, ["kvt", "kw"])) &&
    !asksAboutTightSizing &&
    !asksForPowerDirection
  ) {
    return null;
  }

  const running = context.criteria.estimatedRunningKw;
  const peak = context.criteria.estimatedPeakKw;
  const min = context.criteria.minPowerKw;
  const comfort = context.criteria.recommendedPowerKw ?? context.criteria.targetPowerKw;

  if (running === null && peak === null && min === null && comfort === null) {
    return null;
  }

  return [
    asksForPowerDirection
      ? "Смотреть здесь лучше не просто на красивую цифру в кВт, а на реальную нагрузку и особенно на пуск насоса и холодильника."
      : "Здесь логика такая: не соглашусь брать генератор впритык, потому что смотреть нужно не только на рабочую нагрузку, но и на пусковой момент, особенно если в сценарии есть холодильник или насос.",
    [
      running !== null ? `По вашему расчету рабочая нагрузка около ${running} кВт` : null,
      peak !== null ? `пусковой пик около ${peak} кВт` : null,
      min !== null ? `нижний разумный порог уже примерно от ${min} кВт` : null,
      comfort !== null ? `а комфортный класс ближе к ${comfort} кВт` : null,
    ]
      .filter(Boolean)
      .join(", ") + ".",
    asksForPowerDirection
      ? "То есть 4 кВт здесь может оказаться нижней границей только в очень аккуратном сценарии, а безопаснее обычно смотреть на класс выше, чтобы не пожалеть после первой тяжелой зимней ситуации."
      : "То есть слишком маломощные модели под такую задачу в финальном списке оставлять нельзя: они не закрывают ее надежно даже без нормального запаса на старт.",
    "Под ваш сценарий лучше смотреть генераторы, которые реально держат этот диапазон, а не самые дешевые маломощные варианты.",
  ].join("\n\n");
}

function buildGeneratorWhyInverterReply(context: ReplyContext): string | null {
  const normalized = normalizeText(context.query);
  const lowered = context.query.toLowerCase();

  if (
    !includesAny(normalized, [
      "pochemu invert",
      "zachem invert",
      "pochemu imenno invert",
      "a pochemu invert",
      "pochemu ne invertorn",
      "a ne invertorn",
      "obychnyy benzinovyy",
      "bez invertora",
    ]) &&
    !includesAny(lowered, [
      "почему инвертор",
      "зачем инвертор",
      "почему именно инвертор",
      "почему предложили инвертор",
      "почему вы предложили инвертор",
    ])
  ) {
    return null;
  }

  const reasons: string[] = [];

  if ((context.criteria.estimatedRunningKw ?? 0) > 0 || (context.criteria.estimatedPeakKw ?? 0) > 0) {
    reasons.push(
      `у вас бытовая нагрузка небольшая: рабочая около ${context.criteria.estimatedRunningKw ?? 0} кВт, а главный запас нужен именно под пуск насоса до примерно ${context.criteria.estimatedPeakKw ?? 0} кВт`,
    );
  }

  if (
    context.criteria.needsQuiet === true ||
    context.criteria.applications.includes("dom") ||
    context.criteria.applications.includes("garazh")
  ) {
    reasons.push("для дачи инверторный формат обычно комфортнее по шуму и по общему бытовому сценарию");
  }

  if (context.criteria.phases === 1 || context.criteria.voltage === 220) {
    reasons.push("под однофазную бытовую нагрузку не нужно уходить в более тяжелый класс станции");
  }

  if (context.criteria.needsUsbOutput === true) {
    reasons.push("вы дополнительно упоминали USB, и такие пожелания логичнее смотреть именно в компактном бытовом инверторном классе");
  }

  return [
    "Здесь предложил инверторные, потому что у вас именно бытовой сценарий, а не стройка и не тяжелая постоянная нагрузка.",
    reasons.length
      ? `Если по сути, то ${reasons.join(", ")}.`
      : "Смысл в том, чтобы закрыть насос и освещение без лишнего перебора по мощности и без тяжелой станции.",
    "То есть в вашем случае инверторный генератор нужен не ради самого слова «инверторный», а чтобы попасть в более уместный дачный класс: компактнее, спокойнее по работе и без переплаты за лишнюю мощность.",
    "Если хотите, следующим сообщением могу коротко сравнить инверторный и обычный генератор именно под ваш сценарий, чтобы стало совсем наглядно.",
  ].join("\n\n");
}

function buildGeneratorStressReply(context: ReplyContext): string | null {
  const normalized = normalizeText(context.query);

  if (includesAny(normalized, ["puskovye toki", "chem opasn", "opasn puskov"])) {
    return [
      "Пусковые токи важны потому, что в момент старта насос, холодильник или компрессор кратковременно берут заметно больше, чем в обычной работе.",
      "Если смотреть только на сумму номиналов, генератор на бумаге может выглядеть достаточным, а в реальном запуске будет просаживаться по напряжению, уходить в перегрузку или просто не вытягивать старт.",
      "Поэтому подбираю не только по рабочей нагрузке, а с учетом короткого пикового старта.",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["nominal", "maksimal", "chto vazhnee"])) {
    return [
      "Для подбора важны оба параметра, но смотрят на них по-разному.",
      "Номинальная мощность показывает, что генератор способен держать в нормальной работе, а пиковая или кратковременная помогает пережить старт моторов и компрессоров.",
      "Поэтому ориентир беру по рабочей нагрузке, но запас проверяю именно по пусковому моменту.",
    ].join("\n\n");
  }

  if (
    includesAny(normalized, [
      "kotel obyazatelno",
      "dlya kotla obyazatelno",
      "tolko invert",
      "nuzhen tolko invert",
      "obyazatelen invert",
    ])
  ) {
    return [
      "Нет, для котла не всегда нужен именно инверторный генератор.",
      "Ключевой вопрос здесь не только в слове «инверторный», а в стабильности питания, качестве регулировки напряжения, запасе под пуск насосов и в требованиях самой автоматики котла.",
      "Если хотите, дальше скажу по-человечески, когда под котел достаточно хорошего обычного генератора, а когда инверторный действительно уместнее.",
    ].join("\n\n");
  }

  if (
    (normalized.includes("avr") &&
      includesAny(normalized, ["reshaet vse", "sam po sebe", "lyuboy", "podoydet", "hvatit", "dostatochno", "zakryt vopros"])) ||
    includesAny(normalized, ["avr reshaet", "avr vse", "avr garant"]) ||
    (normalized.includes("avr") &&
      includesAny(normalized, ["lyuboy", "podoydet", "hvatit", "dostatochno", "zakryt vopros"]))
  ) {
    return [
      "Нет, AVR сам по себе не решает все.",
      "Он помогает держать напряжение ровнее, но не отменяет вопроса по качеству формы сигнала, по пусковым токам и по совместимости с чувствительной автоматикой.",
      "То есть AVR — это плюс, но не универсальная гарантия, что любой генератор подойдет под котел или электронику.",
    ].join("\n\n");
  }

  if (
    /kotel|kotla|kotlu|kotle|kotlom|kotlov/.test(normalized) &&
    (includesAny(normalized, [
      "podoydet",
      "sovmestim",
      "bez modeli",
      "model ne znayu",
      "ne sovrete",
      "tochno",
      "garanti",
    ]) ||
      /baxi|buderus|protherm|vaillant|viessmann|ariston/.test(normalized))
  ) {
    return [
      "Честно: без точной модели котла я не буду обещать полную совместимость.",
      "Для котла здесь важны не только AVR или слово «инверторный», а сама автоматика котла, схема подключения, качество питания и запас генератора под пуск насоса.",
      "То есть безопасный круг моделей я сейчас сузить могу, но финальное подтверждение лучше делать по точной модели котла или хотя бы по фото шильдика.",
      "Если хотите, следующим сообщением скажу, что именно посмотреть на котле BAXI, чтобы проверить совместимость без гадания и ложной уверенности.",
    ].join("\n\n");
  }

  if (
    context.criteria.fuels.length > 0 &&
    includesAny(normalized, ["praktichn", "praktichnyy", "raznica ne kritichna"])
  ) {
    return [
      "Если смотреть именно на практичность под ваш сценарий, я бы первым оставил бензиновый вариант.",
      "Он обычно проще в бытовом резерве, легче по исполнению и не тащит за собой лишнюю тяжесть и цену дизельного класса без явной выгоды.",
      "Дизель здесь есть смысл держать как отдельную опцию только если ждете более частую и тяжелую эксплуатацию, где уже важнее ресурс и длинная работа под нагрузкой.",
    ].join("\n\n");
  }

  if (
    includesAny(normalized, ["sravni", "sravnite"]) &&
    includesAny(normalized, ["benzinov", "benzin"]) &&
    includesAny(normalized, ["dizel", "diesel"])
  ) {
    return [
      "Если сравнивать бензиновый и дизельный вариант по делу под ваш сценарий, бензиновый обычно выигрывает по бытовой практичности.",
      "Он легче, проще и чаще оказывается рациональнее по бюджету, когда генератор нужен как резерв, а не под постоянную тяжелую работу.",
      "Дизельный вариант сильнее там, где важны ресурс, длительные сессии и более тяжелый режим, но для обычного дома или дачи это нередко уже лишний класс.",
    ].join("\n\n");
  }

  if (
    (includesAny(normalized, ["benzinov", "benzin"]) && includesAny(normalized, ["dizel", "diesel"])) ||
    (normalized.includes("dizel") && includesAny(normalized, ["smysl", "pereplach", "stoit li", "imeet li"])) ||
    (includesAny(normalized, ["benzinov", "dizel"]) && includesAny(normalized, ["dlya doma", "doma"]))
  ) {
    return [
      "Для дома как резерва бензиновый вариант чаще логичнее, если отключения не постоянные и нагрузка умеренная.",
      "Дизель имеет смысл, когда нужен больший ресурс, более тяжелый режим работы или реально большая нагрузка, но в бытовом резерве он часто выходит тяжелее и дороже без явной выгоды.",
      "Поэтому здесь сначала смотрю на режим, нагрузку и частоту использования, а уже потом выбираю между бензином и дизелем.",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["4 kvt", "ne pereplach"])) {
    return [
      "Взять 4 кВт можно только если они честно закрывают именно ваш сценарий, а не только красивую сумму приборов на бумаге.",
      "Смотрю не на то, сколько техника ест в спокойной работе, а на то, что происходит в старт насоса, холодильника или компрессора, и что из этого включается одновременно.",
      "Если после уточнений видно, что 4 кВт хватает с нормальным запасом, я не буду раздувать класс без причины.",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["nasos vkluchaetsya redko", "nasos redko", "umenshit moshchnost"])) {
    return [
      "Если насос включается редко, это действительно может влиять на выбор комфортного запаса, но совсем вычитать его из расчета все равно нельзя.",
      "Генератор должен хотя бы спокойно переживать его старт в тот момент, когда насос все-таки включится.",
      "Поэтому здесь обычно можно сместить выбор в более компактный класс, но не убирать запас под насос полностью.",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["dobavit avtozapusk", "potom avtozapusk", "mozhno li potom"])) {
    return [
      "Иногда автозапуск потом добавить можно, но это зависит от конкретной модели генератора и от того, поддерживает ли она такую автоматику.",
      "Лучше это закладывать сразу на этапе подбора, иначе потом можно уткнуться в доработки, которые дороже и неудобнее, чем выбрать подходящую модель изначально.",
      "Если автозапуск для вас важен, я сразу отсекаю модели, где этот путь выглядит сомнительно.",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["po sovetu znakomogo", "sovetu znakomogo", "prosto vzyat model"])) {
    return [
      "Потому что даже похожие дома и задачи по факту сильно отличаются по набору нагрузки и по тому, что стартует одновременно.",
      "Модель, которая у знакомого работает спокойно, у вас может оказаться или слабой, или наоборот избыточной и дорогой без пользы.",
      "Поэтому я и отталкиваюсь не от чужого совета, а от вашей реальной нагрузки и сценария работы.",
    ].join("\n\n");
  }

  return null;
}

function buildGeneratorAdvancedConsultationReply(context: ReplyContext): string | null {
  if (context.category !== "generator") {
    return null;
  }

  const normalized = normalizeText(context.query);
  const comparesFuel =
    (includesAny(normalized, ["benzin", "benzinov"]) && includesAny(normalized, ["dizel", "diesel"])) ||
    (normalized.includes("dizel") && includesAny(normalized, ["smysl", "pereplach", "stoit li", "imeet li"]));

  if (comparesFuel) {
    const domesticReserve =
      context.criteria.applications.includes("dom") ||
      context.criteria.applications.includes("rezerv") ||
      context.criteria.applications.includes("garazh");
    const lightDuty =
      (context.criteria.estimatedPeakKw ?? 99) <= 6.5 && (context.criteria.estimatedRunningKw ?? 99) <= 3.5;
    const frequentUse = context.criteria.applications.includes("stroyka") || context.criteria.preferPremium === true;

    return [
      domesticReserve || lightDuty
        ? "Для бытового резерва бензиновый генератор чаще практичнее: он легче, проще в обращении и обычно не тянет за собой лишнюю переплату."
        : "Бензиновый вариант выгоднее там, где важнее меньший вес, простой запуск и нормальная цена без ухода в тяжелый класс.",
      frequentUse
        ? "Дизель имеет смысл когда идет частая или более тяжелая эксплуатация: там он может окупаться по ресурсу и режиму работы."
        : "Дизель оправдан, когда нужен большой ресурс или действительно тяжелый график, но для дома или дачи как резерва он часто выходит дороже и тяжелее без ощутимой выгоды.",
      "Если очень коротко, то бензин здесь про удобство и практичность, а дизель — про ресурс и более тяжелую эксплуатацию.",
    ].join("\n\n");
  }

  if (
    normalized.includes("avr") &&
    includesAny(normalized, ["lyuboy", "podoydet", "hvatit", "dostatochno", "garanti", "reshaet"])
  ) {
    return [
      "РќРµС‚, AVR СЃР°Рј РїРѕ СЃРµР±Рµ РЅРµ РґР°РµС‚ РіР°СЂР°РЅС‚РёСЋ, С‡С‚Рѕ РіРµРЅРµСЂР°С‚РѕСЂ РїРѕРґРѕР№РґРµС‚ Р±РµР· СЂРёСЃРєР°.",
      "РћРЅ РїРѕР»РµР·РµРЅ, РЅРѕ РЅРµ РѕС‚РјРµРЅСЏРµС‚ РІРѕРїСЂРѕСЃР° РїРѕ РїСѓСЃРєРѕРІС‹Рј РЅР°РіСЂСѓР·РєР°Рј, С„РѕСЂРјРµ СЃРёРіРЅР°Р»Р° Рё РїРѕ СЃРѕРІРјРµСЃС‚РёРјРѕСЃС‚Рё СЃ С‡СѓРІСЃС‚РІРёС‚РµР»СЊРЅРѕР№ Р°РІС‚РѕРјР°С‚РёРєРѕР№ РєРѕС‚Р»Р°.",
      "РўРѕ РµСЃС‚СЊ РЅР° AVR РјРѕР¶РЅРѕ СЃРјРѕС‚СЂРµС‚СЊ РєР°Рє РЅР° РїР»СЋСЃ, РЅРѕ РЅРµ РєР°Рє РЅР° РѕР±РµС‰Р°РЅРёРµ В«Р»СЋР±РѕР№ РїРѕРґРѕР№РґРµС‚В».",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["bezopasnee", "bez oshibki"]) && normalized.includes("nasos")) {
    return [
      "РџРѕРґ РЅР°СЃРѕСЃ Р±РµР·РѕРїР°СЃРЅРµРµ РёРґС‚Рё РЅРµ РІ РјРёРЅРёРјР°Р»СЊРЅСѓСЋ РјРѕРґРµР»СЊ, Р° РІ С‚РѕС‚ РІР°СЂРёР°РЅС‚, РіРґРµ РµСЃС‚СЊ РЅРѕСЂРјР°Р»СЊРЅС‹Р№ Р·Р°РїР°СЃ РїРѕРґ РїСѓСЃРє.",
      "РЈ РЅР°СЃРѕСЃР° РЅР° СЃС‚Р°СЂС‚Рµ РЅР°РіСЂСѓР·РєР° РєРѕСЂРѕС‚РєРѕ РІС‹С€Рµ, С‡РµРј РІ РѕР±С‹С‡РЅРѕР№ СЂР°Р±РѕС‚Рµ, РїРѕСЌС‚РѕРјСѓ РІР°СЂРёР°РЅС‚ В«РІРїСЂРёС‚С‹РєВ» СЏ Р±С‹ РЅРµ РѕСЃС‚Р°РІР»СЏР».",
      "РљР°Рє РѕР±С‰РµРµ РїСЂР°РІРёР»Рѕ, Р±РѕР»РµРµ Р±РµР·РѕРїР°СЃРЅС‹Р№ РІС‹Р±РѕСЂ вЂ” С‚РѕС‚, РіРґРµ РµСЃС‚СЊ Р·Р°РїР°СЃ РїРѕ СЂРµР°Р»СЊРЅРѕРјСѓ РїСѓСЃРєРѕРІРѕРјСѓ РїРёРєСѓ, Р° РЅРµ С‚РѕР»СЊРєРѕ РїРѕ РЅРѕРјРёРЅР°Р»Сѓ РЅР° Р±СѓРјР°РіРµ.",
    ].join("\n\n");
  }

  return null;
}

function buildGeneratorPreRecommendationMetaReplyV2(context: ReplyContext): string | null {
  if (context.category !== "generator" || context.result.status !== "clarify") {
    return null;
  }

  const normalized = normalizeText(context.query);

  if (
    (includesAny(normalized, ["benzin", "benzinov"]) && includesAny(normalized, ["dizel", "diesel"])) ||
    includesAny(normalized, ["invertorn", "invertor", "obychnyy benzinovyy", "bez invertora"])
  ) {
    return null;
  }

  if (
    includesAny(normalized, [
      "ves podhodyashch",
      "vse podhodyashchie",
      "ves relevantnyy pul",
      "ves spisok",
      "ne shortlist",
    ])
  ) {
    return [
      "Каталог не прячу: как только добьем последнее обязательное уточнение, могу показать не только shortlist, а весь релевантный пул.",
      "Сейчас торможу только потому, что без этой вводной в список попадут и слабые, и лишне тяжелые модели.",
    ].join("\n\n");
  }

  if (
    parseAskedVariantCount(normalized) !== null ||
    includesAny(normalized, ["pochemu tolko", "pochemu vsego", "pokazhi eshche", "pokazhi bolshe", "pokazhite bolshe"])
  ) {
    return [
      "Пока я еще не свел все к искусственным 2-3 карточкам и не отсекаю что-то просто так.",
      "Но прежде чем расширять список, хочу закрыть одну обязательную вводную, чтобы не смешать в одном пуле слабые и лишне тяжелые модели.",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["sravni"])) {
    return [
      "Сравнить варианты нормально могу, но сначала хочу закрыть одну обязательную вводную, чтобы сравнение было не формальным, а по делу.",
      "После этого сразу разложу их по цене, запасу и практичности именно под ваш сценарий.",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["kakoy iz nih", "vy by vzyali", "vybrali sebe"])) {
    return [
      "Личный выбор скажу честно, но не хочу называть мой вариант вслепую, пока осталась одна незакрытая вводная.",
      "Как только ее добьем, сразу скажу, что бы я оставил первым и почему.",
    ].join("\n\n");
  }

  return null;
}

function parseAskedVariantCount(normalized: string): number | null {
  const explicitMatch = normalized.match(/(?:pochemu\s+)?(?:vsego|tolko|ostalos)\s+(\d+)\s+variant/);
  if (explicitMatch) {
    const count = Number(explicitMatch[1]);
    return Number.isFinite(count) ? count : null;
  }

  const genericMatch = normalized.match(/(\d+)\s+variant/);
  if (genericMatch && includesAny(normalized, ["vsego", "tolko", "pochemu", "ostalos"])) {
    const count = Number(genericMatch[1]);
    return Number.isFinite(count) ? count : null;
  }

  if (includesAny(normalized, ["odin tolko", "tolko odin", "vsego odin", "odin variant", "tolko odin variant"])) {
    return 1;
  }

  if (includesAny(normalized, ["vsego dva", "tolko dva", "dva variant", "vsego 2 variant", "tolko 2 variant"])) {
    return 2;
  }

  if (includesAny(normalized, ["eti 2", "eti dva", "etih 2", "etih dva"])) {
    return 2;
  }

  if (includesAny(normalized, ["vsego tri", "tolko tri", "tri variant", "vsego 3 variant", "tolko 3 variant"])) {
    return 3;
  }

  return null;
}

function formatVariantCount(count: number): string {
  if (count === 1) return "один вариант";
  if (count === 2) return "два варианта";
  if (count === 3) return "три варианта";
  return `${count} вариантов`;
}

function buildVariantCountReply(context: ReplyContext): string | null {
  const normalized = normalizeText(context.query);
  const currentCount = context.result.items.length;
  const lastCount =
    currentCount ||
    context.session.categories[context.category]?.currentShortlist.length ||
    context.session.categories[context.category]?.lastRecommendedIds.length ||
    0;
  const askedCount = parseAskedVariantCount(normalized);

  if (askedCount !== null && lastCount > 1) {
    const lead =
      askedCount === lastCount
        ? `Да, сейчас оставил ${formatVariantCount(lastCount)}.`
        : `Нет, сейчас вижу ${formatVariantCount(lastCount)}.`;

    if (context.category === "generator") {
      const scenario = buildScenarioContext(context.criteria);
      const needContext = buildNeedContextPhrase(context.criteria);
      const scenarioLine = needContext ? `${scenario}, ${needContext}` : scenario;

      return [
        lead,
        `Это не случайное ограничение списка: ${scenarioLine} я оставляю только те генераторы, которые проходят жесткий отбор по рабочей нагрузке и пусковому пику.`,
        "Остальные варианты я сознательно отсеиваю: часть слабее под старт холодильника или насоса, а часть уже уходит в лишний запас, вес и цену без явной пользы для вашей задачи.",
        "Если хотите, дальше в двух фразах сравню именно эти варианты и скажу, какой из них я бы оставил первым под ваш сценарий.",
      ].join("\n\n");
    }

    return [
      lead,
      "Дальше полезнее уже не расширять список, а сузить его по бюджету, уровню шума, бренду или запасу по мощности, чтобы выбор не превращался просто в длинный каталог.",
    ].join("\n\n");
  }

  if (!includesAny(normalized, ["odin tolko", "tolko odin", "vsego odin", "odin variant", "tolko odin variant"])) {
    return null;
  }

  if (lastCount <= 1) {
    return null;
  }

  const plural =
    lastCount === 2 ? "два варианта" : lastCount === 3 ? "три варианта" : `${lastCount} вариантов`;

  return [
    `Нет, сейчас вижу ${plural}.`,
    "Дальше полезнее уже не расширять список, а сузить его по бюджету, уровню шума, бренду или запасу по мощности, чтобы выбор не превращался просто в длинный каталог.",
  ].join("\n\n");
}

function buildWhyOnlyOneOptionReply(context: ReplyContext): string | null {
  const normalized = normalizeText(context.query);
  const currentCount = context.result.items.length;
  const lastCount =
    currentCount ||
    context.session.categories[context.category]?.currentShortlist.length ||
    context.session.categories[context.category]?.lastRecommendedIds.length ||
    0;
  const askedCount = parseAskedVariantCount(normalized);

  if (askedCount !== null && askedCount !== 1) {
    return null;
  }

  if (!includesAny(normalized, ["odin tolko", "tolko odin", "vsego odin", "odin variant", "tolko odin variant"])) {
    return null;
  }

  if (context.category === "generator" && context.criteria.needsUsbOutput === true && context.result.status !== "recommend") {
    return [
      "Сейчас даже не один, а ни одного подтвержденного USB-варианта я не оставил.",
      "По мощности близкие модели есть, но встроенный USB по ним надежно не подтверждается. Поэтому я не называю их USB-генераторами, чтобы не ввести вас в заблуждение.",
      "Если хотите, следующим сообщением покажу ближайшие подходящие модели без подтвержденного USB и отдельно скажу, где именно по ним остается вопрос.",
    ].join("\n\n");
  }

  if (lastCount > 1) {
    return "Нет, не один. Здесь можно смотреть несколько вариантов, просто дальше имеет смысл уже сузить их по бюджету, шуму или бренду, чтобы не растягивать выбор без пользы.";
  }

  if (context.category === "generator" && context.criteria.needsUsbOutput === true) {
    return [
      "Да, сейчас оставил один вариант не случайно.",
      "По мощности под вашу дачную задачу подходящих генераторов больше, но вы отдельно попросили встроенный USB. Я в таком случае не должен просто предполагать, что он есть, поэтому оставляю только ту модель, где USB удалось подтвердить надежно.",
      "Остальные близкие по мощности варианты я не называю как USB-модели, если по ним это свойство не подтверждается. Так безопаснее и честнее для подбора.",
      "Если хотите, следующим сообщением покажу еще 2-3 ближайших варианта без подтвержденного USB, чтобы вы сразу увидели разницу по цене и классу.",
    ].join("\n\n");
  }

  return [
    "Да, под текущие условия пока вижу один действительно близкий вариант.",
    "Это не значит, что товаров больше нет вообще, просто остальные уже заметно дальше по вашему набору требований.",
    "Если хотите, следующим сообщением покажу соседние по мощности и цене модели, чтобы было видно, почему именно этот вариант оказался ближе остальных.",
  ].join("\n\n");
}

function buildGeneratorClarifyAcknowledgement(context: ReplyContext): string | null {
  if (context.category !== "generator") {
    return null;
  }

  const normalized = normalizeText(context.query);

  if (
    includesAny(normalized, [
      "ves podhodyashch",
      "vse podhodyashchie",
      "ves relevantnyy pul",
      "vse relevantnye",
      "ves spisok",
      "ne shortlist",
    ])
  ) {
    return "Понял, нужен не shortlist, а весь подходящий список. Сначала добью одно обязательное уточнение, чтобы в этот пул не попали заведомо слабые или лишне тяжелые варианты.";
  }

  if (
    parseAskedVariantCount(normalized) !== null ||
    includesAny(normalized, [
      "pokazhi varianty",
      "pokazhite varianty",
      "pokazhi eshche",
      "pokazhi bolshe",
      "pokazhite bolshe",
      "pokazhite 5",
      "pokazhite 3",
    ])
  ) {
    return "Покажу варианты, но сначала не хочу стрелять вслепую по каталогу: нужно добить один обязательный момент по нагрузке.";
  }

  if (includesAny(normalized, ["vlezaet v byudzhet", "tolko v byudzhet", "v ramkah byudzheta"])) {
    return "Понял, сначала отрежу все, что выбивается из бюджета, и уже внутри этого коридора оставлю разумные варианты без явной ошибки по мощности.";
  }

  if (includesAny(normalized, ["podeshevle", "deshevle", "byudzhet", "maksimalno deshevo"])) {
    return "Понял, цену беру как приоритет и после уточнения сразу отсортирую shortlist от более бюджетных вариантов.";
  }

  if (includesAny(normalized, ["potishe", "tishe", "po shumu", "ne shumn", "kompaktnee"])) {
    return "Понял, тишину и бытовой комфорт учту как приоритет, но сначала добью одно ключевое уточнение, чтобы не увести вас в неточный класс.";
  }

  if (includesAny(normalized, ["peresoberite"]) && includesAny(normalized, ["zapas", "rezerv", "shortlist"])) {
    return "Понял, пересоберу shortlist под больший запас, но сначала нужно закрыть последнюю обязательную вводную, чтобы запас считался не вслепую.";
  }

  if (includesAny(normalized, ["zapas", "nadezhnee", "nadezhnyy", "pod rezerv", "spokoynee", "uverennyy zapusk"])) {
    return "Понял, запас и надежность учту как приоритет, но сначала нужно закрыть одну техническую дыру во вводных.";
  }

  if (includesAny(normalized, ["ne invertorn", "bez invertora", "obychnyy benzinovyy", "pochemu ne invertorn"])) {
    return "Принял, обычный неинверторный формат тоже готов рассмотреть, если он честно проходит по вашей задаче.";
  }

  if (includesAny(normalized, ["tolko benzinov", "tolko benzin", "tolko obychnye benzinovye"])) {
    return "Понял, оставляю только бензиновые варианты и не смешиваю их с дизельным классом.";
  }

  if (includesAny(normalized, ["tolko dizel", "dizel ne hochu", "sklonyayus k dizelyu", "benzin ili dizel"])) {
    return "Предпочтение по топливу учту отдельно, чтобы не смешивать в подборе лишний класс.";
  }

  if (includesAny(normalized, ["ruchn", "elektrostarter", "elektrostart"])) {
    return "Способ запуска тоже учту: могу либо не переплачивать за электростартер, либо оставить только модели с ним.";
  }

  if (includesAny(normalized, ["sravni"])) {
    return "Сравню и скажу, что бы я оставил первым, но честно делать это лучше уже после последнего уточнения.";
  }

  return null;
}

function buildGeneratorRepeatedClarifyLead(context: ReplyContext): string | null {
  if (context.category !== "generator" || !context.previousAsked) {
    return null;
  }

  return pickTurnVariant(context.session, [
    "Уже сузили задачу, остался один технический момент, без которого не хочу показывать модели вслепую.",
    "До shortlist уже близко, но чтобы не промахнуться по классу, добью еще одно точное уточнение.",
  ]);
}

function buildGeneratorClarifyAcknowledgementV2(context: ReplyContext): string | null {
  if (context.category !== "generator") {
    return null;
  }

  const normalized = normalizeText(context.query);

  if (
    (includesAny(normalized, ["benzin", "benzinov"]) && includesAny(normalized, ["dizel", "diesel"])) ||
    (normalized.includes("dizel") && includesAny(normalized, ["smysl", "pereplach", "stoit li", "imeet li"]))
  ) {
    return "Коротко: бензин практичнее для бытового резерва и редкой эксплуатации, а дизель оправдан, когда нужен больший ресурс и более тяжелый режим. То есть здесь бензин больше про практичность, а дизель — про ресурс.";
  }

  if (
    normalized.includes("avr") &&
    includesAny(normalized, ["lyuboy", "podoydet", "hvatit", "dostatochno", "garanti", "reshaet"])
  ) {
    return "Нет, AVR сам по себе не дает гарантии, что любой генератор подойдет без риска. Это плюс, но не замена нормальной проверки по нагрузке и совместимости.";
  }

  if (
    includesAny(normalized, [
      "ves podhodyashch",
      "vse podhodyashchie",
      "ves relevantnyy pul",
      "ves spisok",
      "ne shortlist",
    ])
  ) {
    return "Понял, важен не короткий shortlist, а весь релевантный пул. Его покажу, как только добью последнюю обязательную вводную, чтобы не смешать в одном списке слабые и лишне тяжелые модели.";
  }

  if (includesAny(normalized, ["sravni"])) {
    return "Сравнение сделаю, но сначала хочу закрыть одну оставшуюся вводную, чтобы оно было не формальным, а по делу.";
  }

  if (includesAny(normalized, ["kakoy iz nih", "kakoy by vy vzyali", "vy by vzyali", "vybrali sebe"])) {
    return "Личный выбор скажу честно, но не хочу называть мой вариант вслепую, пока не закрыта последняя вводная.";
  }

  return null;
}

function buildGeneratorPendingQuestionTail(context: ReplyContext): string | null {
  if (context.category !== "generator" || context.result.status !== "clarify" || !context.result.nextQuestion) {
    return null;
  }

  return [
    "Чтобы дальше идти к моделям без догадок, осталось одно уточнение.",
    context.result.nextQuestion,
  ].join("\n\n");
}

function appendGeneratorPendingQuestion(reply: string, context: ReplyContext): string {
  const tail = buildGeneratorPendingQuestionTail(context);

  if (!tail) {
    return reply;
  }

  const normalizedReply = normalizeText(reply);
  const normalizedQuestion = normalizeText(context.result.nextQuestion || "");

  if (normalizedQuestion && normalizedReply.includes(normalizedQuestion)) {
    return reply;
  }

  return [reply, tail].filter(Boolean).join("\n\n");
}

function buildGeneratorPreRecommendationMetaReply(context: ReplyContext): string | null {
  if (context.category !== "generator" || context.result.status !== "clarify") {
    return null;
  }

  const normalized = normalizeText(context.query);

  if (
    parseAskedVariantCount(normalized) !== null ||
    includesAny(normalized, [
      "pochemu tolko",
      "pochemu vsego",
      "pokazhi eshche",
      "pokazhi bolshe",
      "pokazhite bolshe",
      "ves podhodyashch",
      "vse podhodyashchie",
      "ves relevantnyy pul",
    ])
  ) {
    return [
      "Пока я еще не оставлял финальные две-три карточки и не скрываю каталог.",
      "Сначала закрываю обязательные вводные по нагрузке и режиму, чтобы не показать вам слабый или, наоборот, лишне тяжелый вариант.",
    ].join("\n\n");
  }

  if (includesAny(normalized, ["sravni"])) {
    return [
      "Сравнивать и выбирать лучший вариант полезнее уже после финального уточнения.",
      "Сейчас я еще не хочу называть лидера вслепую, пока не закрыт один обязательный вопрос.",
    ].join("\n\n");
  }

  return null;
}

function ensureGeneratorReplyHasNextStep(reply: string, context: ReplyContext): string {
  if (context.category !== "generator") {
    return reply;
  }

  const normalized = normalizeText(reply);

  if (
    includesAny(normalized, [
      "esli hotite",
      "sleduyushchim soobshcheniem",
      "mogu",
      "sravnyu",
      "ostavlyu",
      "skazhu",
    ])
  ) {
    return reply;
  }

  const closing =
    context.result.items.length > 1
      ? "Если хотите, следующим сообщением коротко сравню первые варианты и скажу, какой из них я бы оставил первым."
      : "Если хотите, следующим сообщением закреплю итоговый вариант и коротко объясню, почему оставил именно его.";

  return [reply, closing].join("\n\n");
}

function finalizeGeneratorConsultationReply(reply: string, context: ReplyContext): string {
  if (context.category !== "generator") {
    return reply;
  }

  if (context.result.status === "clarify") {
    return appendGeneratorPendingQuestion(reply, context);
  }

  return ensureGeneratorReplyHasNextStep(reply, context);
}

function buildConsultationFallback(context: ReplyContext): string {
  const guide = CATEGORY_GUIDES[context.category];

  if (context.category === "spare_parts") {
    const topItem =
      context.result.items[0]?.item ||
      context.result.closestItems[0]?.item ||
      (() => {
        const firstId = context.session.categories.spare_parts?.lastRecommendedIds?.[0];
        return firstId ? context.session.categories.spare_parts?.currentShortlist?.find((candidate) => candidate.item.id === firstId)?.item || null : null;
      })();

    if (topItem && context.criteria.partNumbers.length) {
      return [
        `По артикулу сейчас ближе всего выглядит ${topItem.name}.`,
        context.criteria.compatibilityRequested === true
          ? "Чтобы честно подтвердить совместимость именно с вашей техникой, нужна модель оборудования или хотя бы серия."
          : "Если хотите, следующим сообщением коротко скажу, что это за деталь и что еще лучше проверить перед оформлением.",
      ].join("\n\n");
    }

    if (context.criteria.partNumbers.length) {
      return [
        `По артикулу ${context.criteria.partNumbers[0]} сейчас не вижу точного совпадения в каталоге.`,
        "Если дадите модель техники или описание детали, смогу сузить поиск честнее и без угадывания.",
      ].join("\n\n");
    }
  }

  if (context.category === "generator") {
    const normalizedMetaQuery = normalizeText(context.query);
    const shouldSkipLegacyPreRecommendationMeta =
      (includesAny(normalizedMetaQuery, ["benzin", "benzinov"]) &&
        includesAny(normalizedMetaQuery, ["dizel", "diesel"])) ||
      includesAny(normalizedMetaQuery, [
        "smysl pereplachivat za dizel",
        "stoit li pereplachivat za dizel",
        "imeet li smysl dizel",
        "invertorn",
        "invertor",
        "bez invertora",
        "obychnyy benzinovyy",
      ]);
    const preRecommendationMetaReply =
      buildGeneratorPreRecommendationMetaReplyV2(context) ||
      (!shouldSkipLegacyPreRecommendationMeta ? buildGeneratorPreRecommendationMetaReply(context) : null);
    if (preRecommendationMetaReply) {
      return finalizeGeneratorConsultationReply(preRecommendationMetaReply, context);
    }

    const powerObjectionReply = buildGeneratorPowerObjectionReply(context);
    if (powerObjectionReply) {
      return finalizeGeneratorConsultationReply(powerObjectionReply, context);
    }

    const variantCountReply = buildVariantCountReply(context);
    if (variantCountReply) {
      return finalizeGeneratorConsultationReply(variantCountReply, context);
    }

    const whyOnlyOneReply = buildWhyOnlyOneOptionReply(context);
    if (whyOnlyOneReply) {
      return finalizeGeneratorConsultationReply(whyOnlyOneReply, context);
    }

    const formatComparisonReply = buildGeneratorFormatComparisonReply(context);
    if (formatComparisonReply) {
      return finalizeGeneratorConsultationReply(formatComparisonReply, context);
    }

    const whyInverterReply = buildGeneratorWhyInverterReply(context);
    if (whyInverterReply) {
      return finalizeGeneratorConsultationReply(whyInverterReply, context);
    }

    const stressReply = buildGeneratorStressReply(context);
    if (stressReply) {
      return finalizeGeneratorConsultationReply(stressReply, context);
    }

    const normalizedQuery = normalizeText(context.query);
    const shouldSkipPumpTechFallback =
      context.criteria.pumpDetailsConfirmed === true && normalizedQuery.includes("nasos");

    if (!shouldSkipPumpTechFallback) {
      const techReply = buildGeneratorTechFallback(context.query);
      if (techReply) {
        return finalizeGeneratorConsultationReply(techReply, context);
      }
    }
  }

  if (context.category === "generator" && context.result.criteriaSummary.length) {
    return appendGeneratorPendingQuestion([
      `Смотрю на задачу так: ${context.result.criteriaSummary.slice(0, 3).join(", ")}.`,
      "Как вы и хотели, здесь важнее не брать генератор с лишним запасом, а попасть в бытовой класс с нормальным пусковым резервом.",
      "Если хотите, следующим сообщением сузим выбор до одной-двух моделей по бюджету или по бренду.",
    ].join("\n\n"), context);
  }

  if (!guide) {
    return [
      "Понял вопрос. Могу коротко объяснить логику выбора по этой группе и потом сразу перевести ее в конкретные модели из каталога.",
      "Если дадите чуть больше контекста по задаче, отвечу еще точнее.",
    ].join("\n\n");
  }

  return [
    guide.summary,
    guide.factors[0],
    guide.quickAnswers[0],
  ].join("\n\n");
}

function shouldPreviewClosestItemsInClarify(context: ReplyContext): boolean {
  if (!context.previousAsked || context.result.closestItems.length === 0) {
    return false;
  }

  if (context.category === "generator" && context.result.askedFieldKey?.startsWith("generator_")) {
    return false;
  }

  return true;
}

function buildClarifyReply(context: ReplyContext): string {
  const summary =
    context.result.criteriaSummary.length > 0
      ? `Пока понял так: ${context.result.criteriaSummary.slice(0, 3).join(", ")}.`
      : pickTurnVariant(context.session, [
          "Хочу попасть сразу в подходящий класс техники, поэтому уточню один важный момент.",
          "Чтобы не стрелять мимо каталога, быстро сузим задачу одним точным вопросом.",
        ]);

  const generatorLead =
    buildGeneratorClarifyAcknowledgementV2(context) ||
    buildGeneratorClarifyAcknowledgement(context) ||
    buildGeneratorRepeatedClarifyLead(context);
  const assumptionLine =
    [context.result.assumptionNotes?.[0] || null, generatorLead].filter(Boolean).join("\n\n") || null;

  if (shouldPreviewClosestItemsInClarify(context)) {
    const preview = context.result.closestItems
      .slice(0, 2)
      .map((candidate, index) => `${index + 1}. ${formatItem(candidate)}`)
      .join("\n\n");

    return [
      summary,
      generatorLead,
      "Чтобы не тянуть с выбором, уже покажу ближайшие варианты из каталога:",
      preview,
      "Если ответите еще на один момент, я уже сужу выбор точнее и ближе к покупке.",
    ].join("\n\n");
  }

  return [summary, assumptionLine, context.result.nextQuestion || "Уточните, пожалуйста, задачу."]
    .filter(Boolean)
    .join("\n\n");
}

function buildGeneratorRecommendationIntro(context: ReplyContext): string {
  const normalizedQuery = normalizeText(context.query);
  const summary = context.result.criteriaSummary;
  const running = summary.find((line) => line.includes("рабочая нагрузка"));
  const peak = summary.find((line) => line.includes("пусковой пик"));
  const assumptionLine = context.result.assumptionNotes?.[0] || null;
  const itemCount = context.result.items.length;
  const needsPhrase = buildGeneratorNeedsPhrase(context.criteria);
  const needContext = buildNeedContextPhrase(context.criteria);
  const scenarioContext = buildScenarioContext(context.criteria);
  const smallDomesticScenario =
    context.criteria.applications.includes("dom") ||
    context.criteria.applications.includes("garazh") ||
    context.criteria.applications.includes("rezerv") ||
    (((context.criteria.estimatedPeakKw ?? 99) <= 5.5 || (context.criteria.recommendedPowerKw ?? 99) <= 5.5) &&
      (context.criteria.estimatedRunningKw ?? 99) <= 3.5 &&
      context.criteria.phases !== 3);
  const domesticFuelLine =
    !context.criteria.fuels.length &&
    smallDomesticScenario &&
    (context.criteria.recommendedPowerKw ?? context.criteria.targetPowerKw ?? context.criteria.estimatedPeakKw ?? 99) <= 5.5
      ? `По виду топлива здесь сознательно держусь бензинового бытового класса: ${needContext || scenarioContext} дизель обычно уже тяжелее, дороже и с лишним запасом. Если для вас принципиален именно дизель, отдельно сразу пересоберу подбор под него.`
      : null;
  const explicitFuelLine =
    context.criteria.fuels.includes("dizel")
      ? "Вы сразу указали дизель, поэтому ниже оставляю только дизельные модели без примеси бензиновых вариантов."
      : context.criteria.fuels.includes("benzin")
        ? "Вы сразу указали бензиновый вариант, поэтому ниже оставляю только бензиновые модели без ухода в дизельный класс."
        : null;
  const inverterLine =
    context.criteria.needsInverter === true
      ? itemCount > 1
        ? `Именно поэтому ниже оставляю инверторные модели: ${needContext || scenarioContext} это более уместный класс, чем обычная тяжелая станция.`
        : `Именно поэтому ниже оставляю инверторный вариант: ${needContext || scenarioContext} это более уместный класс, чем обычная тяжелая станция.`
      : null;
  const usbLine =
    context.criteria.needsUsbOutput === true
      ? itemCount > 1
        ? "По встроенному USB я отдельно перепроверил подходящие по мощности модели и ниже оставляю только те варианты, где это удалось подтвердить."
        : "По встроенному USB я отдельно перепроверил подходящие по мощности модели. Сейчас надежно подтвержден один вариант, поэтому не растягиваю список искусственно."
      : null;
  const budgetLine =
    context.criteria.budgetMax !== null &&
    includesAny(normalizedQuery, ["byudzhet", "ulozh", "podeshevle", "deshevle", "dorogo"])
      ? `По бюджету держу ориентир ${toPrettyPrice(context.criteria.budgetMax, null)}: не увести вас в лишнюю переплату и при этом не скатиться в слабый класс.`
      : null;

  if (running || peak) {
    return [
      itemCount > 1
        ? "По вашей задаче уже можно предметно смотреть модели."
        : "По вашей задаче уже можно предметно смотреть конкретный вариант.",
      capitalizeFirst([running, peak].filter(Boolean).join(", ") + "."),
      `Смотрю без лишнего запаса: здесь важнее попасть в реальную нагрузку ${needContext || scenarioContext}, а не уходить в тяжелые станции с большим перебором.`,
      assumptionLine,
      budgetLine,
      explicitFuelLine,
      domesticFuelLine,
      inverterLine,
      usbLine,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return ["По вашему запросу уже можно показать конкретные варианты из каталога.", domesticFuelLine || "", inverterLine || "", usbLine || ""]
    .filter(Boolean)
    .join("\n\n");
}

function buildGeneratorPreferenceRefinementReply(context: ReplyContext): string | null {
  if (context.category !== "generator" || context.result.items.length === 0) {
    return null;
  }

  const normalized = normalizeText(context.query);
  const hadPreviousShortlist = (context.session.categories[context.category]?.lastRecommendedIds.length || 0) > 0;
  const budgetFlexCue = includesAny(normalized, [
    "gotov podnyatsya po byudzhetu",
    "gotov podnyat byudzhet",
    "gotov doplatit",
    "mogu doplatit",
    "mogu podnyat byudzhet",
    "spokoystvie i zapas",
    "bolee nadezhnyy variant",
  ]);
  const explicitReserveCue =
    includesAny(normalized, ["zapas", "spokoynee", "spokoystv", "nadezhnee", "pod rezerv", "uverennyy zapusk"]) ||
    budgetFlexCue;

  if (!hadPreviousShortlist) {
    return null;
  }

  const wantsBudget =
    (!budgetFlexCue && includesAny(normalized, ["podeshevle", "deshevle", "po cene", "byudzhetnee"])) ||
    (!explicitReserveCue && context.criteria.preferBudget === true);
  const wantsQuiet =
    includesAny(normalized, ["potishe", "tishe", "ne shumn", "po shumu", "kompaktnee"]) || context.criteria.needsQuiet === true;
  const wantsReserve = explicitReserveCue || context.criteria.preferPremium === true;

  if (!wantsBudget && !wantsQuiet && !wantsReserve) {
    return null;
  }

  const first = context.result.items[0]?.item;
  const second = context.result.items[1]?.item;
  const firstPrice = first ? toPrettyPrice(first.priceValue, first.priceText) : null;
  const secondPrice = second ? toPrettyPrice(second.priceValue, second.priceText) : null;
  const needContext = buildNeedContextPhrase(context.criteria);
  const scenarioContext = buildScenarioContext(context.criteria);
  const taskLine = needContext || scenarioContext;

  if (wantsBudget && first && !second) {
    const cautiousBudgetCue = includesAny(normalized, ["pozhalet", "ne vprityk", "bez oshibki", "ne riskovat", "balans"]);

    return [
      cautiousBudgetCue
        ? `РќРёР¶Рµ РїРѕ С†РµРЅРµ Р±РµР· РЅРµРїСЂРёСЏС‚РЅРѕРіРѕ РєРѕРјРїСЂРѕРјРёСЃСЃР° Р·РґРµСЃСЊ СѓР¶Рµ РЅРµ СЂРµР¶Сѓ: РїРµСЂРІС‹Рј РѕСЃС‚Р°РІР»СЏСЋ ${first.name}${firstPrice ? ` Р·Р° ${firstPrice}` : ""}.`
        : `Р•СЃР»Рё СЃРјРѕС‚СЂРµС‚СЊ РґРµС€РµРІР»Рµ, С‚Рѕ РІ Р±РµР·РѕРїР°СЃРЅРѕРј РґРёР°РїР°Р·РѕРЅРµ Р·РґРµСЃСЊ РїРѕ СЃСѓС‚Рё РѕСЃС‚Р°РµС‚СЃСЏ РѕРґРёРЅ РІР°СЂРёР°РЅС‚: ${first.name}${firstPrice ? ` Р·Р° ${firstPrice}` : ""}.`,
      `РћРЅ Р·Р°РєСЂС‹РІР°РµС‚ РІР°С€Сѓ РЅР°РіСЂСѓР·РєСѓ ${taskLine} Р±РµР· РїСЂРѕРІР°Р»Р° РїРѕ РїСѓСЃРєРѕРІРѕРјСѓ СЂРµР·РµСЂРІСѓ, РїРѕСЌС‚РѕРјСѓ РґР°Р»СЊС€Рµ РѕС‚СЃРµС‡РµРЅРёРµ РїРѕ С†РµРЅРµ СѓР¶Рµ СѓРїРёСЂР°РµС‚СЃСЏ РІ СЂРёСЃРє РІР·СЏС‚СЊ РіРµРЅРµСЂР°С‚РѕСЂ РІРїСЂРёС‚С‹Рє.`,
      "Р•СЃР»Рё С…РѕС‚РёС‚Рµ, СЃР»РµРґСѓСЋС‰РёРј СЃРѕРѕР±С‰РµРЅРёРµРј РєРѕСЂРѕС‚РєРѕ РїРѕРєР°Р¶Сѓ, РіРґРµ РёРјРµРЅРЅРѕ Сѓ РґРµС€РµРІС‹С… Р°Р»СЊС‚РµСЂРЅР°С‚РёРІ РЅР°С‡РёРЅР°РµС‚СЃСЏ РЅРµР¶РµР»Р°С‚РµР»СЊРЅС‹Р№ РєРѕРјРїСЂРѕРјРёСЃСЃ.",
    ].join("\n\n");
  }

  if (wantsBudget && first) {
    return [
      `Если по цене хочется подешевле, тогда первым оставляю ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`,
      `Это сейчас самый доступный вариант из тех, которые реально проходят по вашей нагрузке ${taskLine}. То есть здесь экономия идет без ухода в заведомо слабый класс.`,
      second
        ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} держу рядом как вариант с большим запасом, если захотите спокойнее по резерву, но по цене он уже выше.`
        : null,
      "Ниже оставляю карточки уже в этом порядке, чтобы можно было спокойно выбрать без переплаты.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (wantsQuiet && first && !second) {
    const priceNotCritical = includesAny(normalized, ["podorozhe", "cena ne tak vazhna", "cena ne glavnoe"]);

    return [
      priceNotCritical
        ? `Р•СЃР»Рё РіРѕС‚РѕРІС‹ С‡СѓС‚СЊ РґРѕРїР»Р°С‚РёС‚СЊ СЂР°РґРё С‚РёС€РёРЅС‹, С‚Рѕ РїРµСЂРІС‹Рј РІСЃРµ СЂР°РІРЅРѕ РѕСЃС‚Р°РІР»СЏСЋ ${first.name}${firstPrice ? ` Р·Р° ${firstPrice}` : ""}.`
        : `РџРѕ С‚РёС…РѕРјСѓ Р±С‹С‚РѕРІРѕРјСѓ С„РѕСЂРјР°С‚Сѓ Р·РґРµСЃСЊ СѓР¶Рµ С„Р°РєС‚РёС‡РµСЃРєРё РѕРґРёРЅ СѓРјРµСЃС‚РЅС‹Р№ РІР°СЂРёР°РЅС‚: ${first.name}${firstPrice ? ` Р·Р° ${firstPrice}` : ""}.`,
      `РћРЅ Рё С‚Р°Рє СЃС‚РѕРёС‚ РІ Р±РѕР»РµРµ С‚РёС…РѕРј РєР»Р°СЃСЃРµ РїРѕРґ ${taskLine}, РїРѕСЌС‚РѕРјСѓ РґР°Р»СЊС€Рµ РІС‹Р±РѕСЂ СѓР¶Рµ РЅРµ РїСЂРѕ СЂР°СЃС€РёСЂРµРЅРёРµ shortlist, Р° РїСЂРѕ С‚Рѕ, РіРѕС‚РѕРІС‹ Р»Рё РІС‹ РїР»Р°С‚РёС‚СЊ Р·Р° Р±РѕР»РµРµ РґРµР»РёРєР°С‚РЅС‹Р№ С„РѕСЂРјР°С‚.`,
      "Р•СЃР»Рё С…РѕС‚РёС‚Рµ, СЃР»РµРґСѓСЋС‰РёРј СЃРѕРѕР±С‰РµРЅРёРµРј РєРѕСЂРѕС‚РєРѕ РїРѕСЏСЃРЅСЋ, С‡РµРј Р±РѕР»РµРµ РґРµС€РµРІС‹Рµ РІР°СЂРёР°РЅС‚С‹ РїСЂРѕРёРіСЂС‹РІР°СЋС‚ РёРјРµРЅРЅРѕ РїРѕ С€СѓРјСѓ.",
    ].join("\n\n");
  }

  if (wantsQuiet && first) {
    return [
      `Если важнее тишина и бытовой комфорт, первым оставляю ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`,
      `Под ${taskLine} здесь логика такая: лучше взять более уместный по формату вариант, чем просто более тяжелый генератор с лишним запасом.`,
      second
        ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} оставляю вторым, если захотите чуть больше резерва и готовы мириться с менее деликатным форматом.`
        : null,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (wantsReserve && second) {
    return [
      `Если важнее запас и спокойнее по резерву, тогда первым уже смотрю ${second.name}${secondPrice ? ` за ${secondPrice}` : ""}.`,
      `Он выше по резерву мощности, поэтому под ${taskLine} спокойнее переносит одновременный старт нагрузки.`,
      first && first !== second
        ? `${first.name}${firstPrice ? ` за ${firstPrice}` : ""} при этом никуда не пропадает: это более экономичный вариант, если не хочется переплачивать за дополнительный запас.`
        : null,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return null;
}

function buildGeneratorShortlistStrategyReply(context: ReplyContext): string | null {
  if (context.category !== "generator" || context.result.items.length === 0) {
    return null;
  }

  const categoryState = context.session.categories[context.category];
  const previousShortlist = categoryState?.currentShortlist || [];
  const previousIds = previousShortlist.map((candidate) => candidate.item.id);
  const currentIds = context.result.items.map((candidate) => candidate.item.id);
  const shortlistStrategy = context.result.shortlistStrategy || null;
  const rankingCriterion = context.result.rankingCriterion || "default";
  const poolSize = context.result.candidatePool?.length || categoryState?.candidatePool.length || context.result.items.length;

  if (
    !previousShortlist.length ||
    previousShortlist.length <= 1 ||
    shortlistStrategy === null ||
    shortlistStrategy === "initial" ||
    rankingCriterion === "default"
  ) {
    return null;
  }

  const first = context.result.items[0]?.item;
  const second = context.result.items[1]?.item;
  const firstPrice = first ? toPrettyPrice(first.priceValue, first.priceText) : null;
  const secondPrice = second ? toPrettyPrice(second.priceValue, second.priceText) : null;
  const needContext = buildNeedContextPhrase(context.criteria);
  const scenarioContext = buildScenarioContext(context.criteria);
  const taskLine = needContext || scenarioContext;
  const normalizedQuery = normalizeText(context.query);
  const explicitRebuildAsked =
    includesAny(normalizedQuery, ["peresober", "peresobir", "zanovo", "eshche raz"]) &&
    includesAny(normalizedQuery, ["shortlist", "variant", "spisok"]);
  const budgetMentioned =
    includesAny(normalizedQuery, ["byudzhet", "byudzhetn", "deshevle", "podeshevle"]) ||
    context.criteria.budgetMin !== null ||
    context.criteria.budgetMax !== null;
  const budgetCap = toPrettyPrice(context.criteria.budgetMax, null);
  const rankingLabel =
    rankingCriterion === "price"
      ? "по цене"
      : rankingCriterion === "quiet"
        ? "по тишине и компактности"
        : rankingCriterion === "reserve"
          ? "по запасу мощности"
          : rankingCriterion === "reliability"
            ? "по надежности"
            : rankingCriterion === "more_options"
              ? "по расширенному списку"
              : "по текущему приоритету";
  const reconsideredLine =
    shortlistStrategy === "rerank_candidate_pool"
      ? `Я не крутил те же самые ${previousShortlist.length} карточки по кругу, а пересмотрел весь уже собранный релевантный пул из ${poolSize} моделей и пересортировал его ${rankingLabel}.`
      : `Я заново пересобрал shortlist по всему релевантному каталогу под приоритет ${rankingLabel}, а не просто повторил прошлые карточки.`;
  const changedLine =
    previousIds.join("|") !== currentIds.join("|")
      ? `Верх списка реально обновился: сейчас первым идет ${first?.name || "этот вариант"}${firstPrice ? ` за ${firstPrice}` : ""}.`
      : `Первый вариант остался тем же не потому, что я уперся в старый список, а потому что после пересмотра всего пула он все равно лучше других держится ${rankingLabel}.`;
  const rebuildIntentLine =
    explicitRebuildAsked && previousIds.join("|") === currentIds.join("|")
      ? "Пересобрал shortlist заново именно как вы попросили: не из старой выдачи по кругу, а с повторной проверкой всего релевантного пула."
      : explicitRebuildAsked
        ? "Пересобрал shortlist заново именно как вы попросили, с повторной проверкой всего релевантного пула."
        : null;
  const whyTopLine =
    rankingCriterion === "price"
      ? `Сейчас наверх поднял модели, которые проходят по вашей нагрузке ${taskLine} и при этом дают самую низкую цену без провала по пусковому резерву.`
      : rankingCriterion === "quiet"
        ? `Сейчас наверх поднял более тихие и компактные варианты, чтобы ${taskLine} не уходил в тяжелый и шумный класс без явной пользы.`
        : rankingCriterion === "reserve"
          ? `Сейчас наверх поднял модели с более спокойным запасом мощности, чтобы ${taskLine} увереннее переносил одновременный старт нагрузки.`
          : rankingCriterion === "reliability"
            ? `Сейчас наверх поднял варианты, которые выглядят сильнее по общему уровню исполнения, бренду и стабильности под ${taskLine}.`
            : `Сейчас наверху те варианты, которые лучше других совпали с вашей задачей ${taskLine}.`;
  const whyOthersCutLine =
    rankingCriterion === "price"
      ? "Остальные ушли ниже либо потому, что дороже без ощутимой выгоды, либо потому, что на грани по реальной нагрузке и пуску."
      : rankingCriterion === "quiet"
        ? "Остальные ушли ниже, потому что тяжелее, шумнее или просто менее удобны в бытовом сценарии."
        : rankingCriterion === "reserve"
          ? "Остальные ушли ниже, потому что либо дают меньше резерва, либо уже начинают добавлять лишний вес и переплату без явной пользы."
          : rankingCriterion === "reliability"
            ? "Остальные ушли ниже, потому что по совокупности бренда, формата и запаса выглядят слабее именно под ваш сценарий."
            : "Остальные ушли ниже, потому что либо слабее по задаче, либо добавляют лишний запас и цену без понятной выгоды.";

  return [
    rebuildIntentLine,
    reconsideredLine,
    changedLine,
    first ? whyTopLine : null,
    budgetMentioned && rankingCriterion !== "price"
      ? budgetCap
        ? `\u041F\u043E \u0431\u044E\u0434\u0436\u0435\u0442\u0443 \u0442\u043E\u0436\u0435 \u0434\u0435\u0440\u0436\u0443 \u0440\u0430\u043C\u043A\u0443 ${budgetCap}: \u043D\u0430\u0432\u0435\u0440\u0445\u0443 \u043E\u0441\u0442\u0430\u0432\u043B\u044F\u044E \u0432\u0430\u0440\u0438\u0430\u043D\u0442\u044B, \u043A\u043E\u0442\u043E\u0440\u044B\u0435 \u0432 \u043D\u0435\u0451 \u0443\u043A\u043B\u0430\u0434\u044B\u0432\u0430\u044E\u0442\u0441\u044F \u0431\u0435\u0437 \u0443\u0445\u043E\u0434\u0430 \u0432 \u0441\u043B\u0430\u0431\u044B\u0439 \u043A\u043B\u0430\u0441\u0441.`
        : "\u041F\u043E \u0431\u044E\u0434\u0436\u0435\u0442\u0443 \u0442\u043E\u0436\u0435 \u0434\u0435\u0440\u0436\u0443 \u0440\u0430\u043C\u043A\u0443: \u043D\u0430\u0432\u0435\u0440\u0445\u0443 \u043E\u0441\u0442\u0430\u0432\u043B\u044F\u044E \u0432\u0430\u0440\u0438\u0430\u043D\u0442\u044B \u0431\u0435\u0437 \u043B\u0438\u0448\u043D\u0435\u0439 \u043F\u0435\u0440\u0435\u043F\u043B\u0430\u0442\u044B \u0438 \u0431\u0435\u0437 \u0443\u0445\u043E\u0434\u0430 \u0432 \u0441\u043B\u0430\u0431\u044B\u0439 \u043A\u043B\u0430\u0441\u0441."
      : null,
    second
      ? `Рядом оставил ${second.name}${secondPrice ? ` за ${secondPrice}` : ""}, чтобы у вас был не один слепой вариант, а понятная альтернатива для сравнения.`
      : null,
    whyOthersCutLine,
    explicitRebuildAsked && previousIds.join("|") === currentIds.join("|")
      ? "Если нужно, следующим сообщением уже не просто пересоберу список, а оставлю 2 самых разумных варианта или сразу назову один оптимальный под ваш сценарий."
      : null,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildGeneratorPreferenceRefinementReplyV2(context: ReplyContext): string | null {
  if (context.category !== "generator" || context.result.items.length === 0) {
    return null;
  }

  const normalized = normalizeText(context.query);
  const previousUserMessage =
    [...context.session.history].reverse().find((entry) => entry.role === "user")?.content || "";
  const previousUserNormalized = normalizeText(previousUserMessage);
  const categoryState = context.session.categories[context.category];
  const hadPreviousShortlist = (categoryState?.lastRecommendedIds.length || 0) > 0;
  const answeredPriorityQuestion =
    categoryState?.pendingQuestionKey === "generator_priority" && context.result.status === "recommend";
  const budgetFlexCue = includesAny(normalized, [
    "gotov podnyatsya po byudzhetu",
    "gotov podnyat byudzhet",
    "gotov doplatit",
    "mogu doplatit",
    "mogu podnyat byudzhet",
    "spokoystvie i zapas",
    "bolee nadezhnyy variant",
  ]);
  const explicitBudgetCue =
    includesAny(normalized, ["podeshevle", "deshevle", "po cene", "byudzhetnee", "dorogo"]) ||
    (normalized.includes("byudzhet") && !budgetFlexCue);
  const explicitQuietCue = includesAny(normalized, [
    "potishe",
    "tishe",
    "ne shumn",
    "po shumu",
    "kompaktnee",
    "shum vazhen",
    "sosedi",
  ]);
  const explicitReserveCue =
    includesAny(normalized, ["zapas", "spokoynee", "spokoystv", "nadezhnee", "pod rezerv", "uverennyy zapusk"]) ||
    budgetFlexCue;

  const wantsBudget = explicitBudgetCue || (!explicitReserveCue && answeredPriorityQuestion && context.criteria.preferBudget === true);
  const wantsQuiet = explicitQuietCue || (answeredPriorityQuestion && context.criteria.needsQuiet === true);
  const wantsReserve = explicitReserveCue || (answeredPriorityQuestion && context.criteria.preferPremium === true);
  const repeatedPriceObjection =
    includesAny(normalized, ["dorogo", "podeshevle", "deshevle", "byudzhet"]) &&
    !explicitReserveCue &&
    context.criteria.budgetMax === null &&
    includesAny(previousUserNormalized, ["dorogo", "podeshevle", "deshevle", "byudzhet"]);
  const priceObjection = includesAny(normalized, ["dorogo", "pereplata", "dorozhe"]);
  const singleCheapestAsk = includesAny(normalized, ["samyy byudzhetnyy", "samyy deshevyy", "odin variant", "odin samyy"]);
  const sameListComplaint = includesAny(normalized, ["to zhe samoe", "pochti to zhe", "tozhe samoe", "pochti tot zhe"]);

  if (!hadPreviousShortlist && !(answeredPriorityQuestion && (wantsBudget || wantsQuiet))) {
    return null;
  }

  if (!sameListComplaint && !wantsBudget && !wantsQuiet && !wantsReserve) {
    return null;
  }

  const first = context.result.items[0]?.item;
  const second = context.result.items[1]?.item;
  const firstPrice = first ? toPrettyPrice(first.priceValue, first.priceText) : null;
  const secondPrice = second ? toPrettyPrice(second.priceValue, second.priceText) : null;
  const needContext = buildNeedContextPhrase(context.criteria);
  const scenarioContext = buildScenarioContext(context.criteria);
  const taskLine = needContext || scenarioContext;
  const taskSuffix = taskLine ? ` ${taskLine}` : "";
  const budgetCap = toPrettyPrice(context.criteria.budgetMax, null);
  const budgetContextLine =
    context.criteria.budgetMax !== null
      ? `По бюджету тоже держу ориентир ${budgetCap}: не уводить вас в лишнюю переплату и при этом не провалиться в слабый класс.`
      : includesAny(normalized, ["byudzhet", "dorogo"])
        ? "По бюджету тоже держу рамку: не уводить вас в лишнюю переплату и при этом не провалиться в слабый класс."
        : null;

  if (sameListComplaint) {
    return [
      "Понимаю, почему со стороны это выглядит почти тем же списком.",
      "Смысл пересборки здесь не в том, чтобы любой ценой перевернуть shortlist, а в том, чтобы опустить класс до реально нужного под поочередный запуск и убрать лишнюю переплату за запас.",
      first ? `Сейчас первым держу ${first.name}${firstPrice ? ` за ${firstPrice}` : ""} как более точный бюджетный вариант.` : null,
      second ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} оставляю рядом уже как следующий шаг по запасу, если захотите спокойнее по резерву.` : null,
      "Ниже оставляю карточки уже в этом порядке, чтобы можно было сравнить не только названия, а саму разницу по цене и запасу.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (repeatedPriceObjection) {
    return [
      "Понял, уперлись именно в цену и гонять те же карточки по кругу дальше смысла нет.",
      "Назовите, пожалуйста, верхнюю границу бюджета одним числом, и я сразу отсеку лишнее и оставлю только те варианты, которые реально проходят по нагрузке без явного риска.",
      first
        ? `Сейчас нижней границей из уже безопасных вариантов выглядит ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}, и дальше уже важно понять, насколько ниже по цене вы хотите уйти.`
        : null,
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (wantsBudget && wantsQuiet && first) {
    return [
      `Если держать в фокусе и тишину, и бюджет, первым оставляю ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`,
      `Смотрю здесь на баланс: не уходить в слишком шумный и тяжелый класс, но и не переплачивать там, где задача ${taskLine || "уже понятна"} закрывается спокойнее.`,
      budgetContextLine,
      second
        ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} держу рядом как альтернативу, если готовы добавить в цене ради еще более деликатного формата или большего запаса.`
        : null,
      "Ниже оставляю карточки уже в этом порядке, чтобы можно было спокойно выбрать по балансу тишины и цены без лишней переплаты.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (wantsBudget && first && !second) {
    const cautiousBudgetCue = includesAny(normalized, ["pozhalet", "ne vprityk", "bez oshibki", "ne riskovat", "balans"]);

    return [
      cautiousBudgetCue
        ? `По цене без неприятного компромисса здесь остаётся один рекомендованный вариант: ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`
        : `Если держаться более низкой цены, то рекомендованный вариант здесь один: ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`,
      `Это модель из каталога, которая проходит по вашей нагрузке${taskSuffix} без провала по пусковому резерву, поэтому заметно дешевле здесь уже будет рискованнее.`,
      budgetContextLine,
      "Ниже оставляю карточку этой модели, чтобы можно было спокойно проверить цену и характеристики.",
      "Если хотите, следующим сообщением коротко покажу, где именно у более дешёвых альтернатив начинается нежелательный компромисс.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (wantsBudget && first) {
    return [
      singleCheapestAsk
        ? `Если нужен один самый бюджетный безопасный вариант, то первым оставляю ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`
        : priceObjection
          ? `Понял по возражению о цене: самым доступным безопасным вариантом здесь остается ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`
          : `Если по цене хочется подешевле, то первым оставляю ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`,
      `Это сейчас самый доступный вариант из тех, которые реально проходят по вашей нагрузке${taskSuffix}. То есть экономия здесь идёт без ухода в заведомо слабый класс.`,
      budgetContextLine,
      second
        ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} держу рядом как вариант с большим запасом, если захотите спокойнее по резерву, но по цене он уже выше.`
        : null,
      "Ниже оставляю карточки уже в этом порядке, чтобы можно было спокойно выбрать без переплаты.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (wantsQuiet && first && !second) {
    const priceNotCritical = includesAny(normalized, ["podorozhe", "cena ne tak vazhna", "cena ne glavnoe"]);

    return [
      priceNotCritical
        ? `Если готовы чуть доплатить ради тишины, то рекомендованный вариант здесь всё равно один: ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`
        : `По тихому бытовому формату здесь фактически остаётся один уместный рекомендованный вариант: ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`,
      `Это модель из каталога, которая лучше остальных подходит${taskSuffix}: она даёт более деликатный по шуму формат без лишнего перебора по мощности.`,
      budgetContextLine,
      "Ниже оставляю карточку этой модели, чтобы можно было сразу проверить цену, формат и характеристики.",
      "Если хотите, следующим сообщением коротко поясню, чем более дешёвые варианты проигрывают именно по тишине.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (wantsQuiet && first) {
    return [
      `Если важнее тишина и бытовой комфорт, первым оставляю ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.`,
      `Под вашу задачу${taskSuffix} логика такая: лучше взять более уместный по формату вариант, чем просто более тяжёлый генератор с лишним запасом.`,
      budgetContextLine,
      second
        ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} оставляю вторым, если захотите чуть больше резерва и готовы мириться с менее деликатным форматом.`
        : null,
      "Ниже оставляю карточки уже в этом порядке, чтобы можно было сравнить их спокойно и по делу.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (wantsReserve && second) {
    return [
      `Если важнее запас и спокойнее по резерву, тогда первым уже смотрю ${second.name}${secondPrice ? ` за ${secondPrice}` : ""}.`,
      `Он выше по резерву мощности, поэтому под вашу задачу${taskSuffix} спокойнее переносит одновременный старт нагрузки.`,
      budgetContextLine,
      first && first !== second
        ? `${first.name}${firstPrice ? ` за ${firstPrice}` : ""} при этом никуда не пропадает: это более экономичный вариант, если не хочется переплачивать за дополнительный запас.`
        : null,
      "Ниже оставляю карточки в этом порядке, чтобы было проще сравнить спокойный вариант и более экономичный.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return null;
}

function buildGeneratorNonSimultaneousRefinementReply(context: ReplyContext): string | null {
  if (context.category !== "generator" || context.result.items.length === 0) {
    return null;
  }

  const normalized = normalizeText(context.query);
  if (
    !includesAny(normalized, [
      "po ocheredi",
      "ne srazu",
      "ne vse srazu",
      "ne odnovremen",
      "po otdelnosti",
      "po otdelno",
    ])
  ) {
    return null;
  }

  const first = context.result.items[0]?.item;
  const second = context.result.items[1]?.item;
  const firstPrice = first ? toPrettyPrice(first.priceValue, first.priceText) : null;
  const secondPrice = second ? toPrettyPrice(second.priceValue, second.priceText) : null;
  const taskLine = buildNeedContextPhrase(context.criteria) || buildScenarioContext(context.criteria);

  return [
    "Если нагрузка у вас пойдет по очереди, подбор можно держать ближе к реальной рабочей схеме, а не к самому жесткому пусковому сценарию.",
    taskLine ? `Поэтому shortlist я сейчас смотрю под задачу ${taskLine} уже без лишней переплаты за запас, который вам не нужен каждый раз.` : null,
    first ? `Базовым вариантом здесь тогда оставляю ${first.name}${firstPrice ? ` за ${firstPrice}` : ""}.` : null,
    second
      ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} держу рядом, если захотите чуть спокойнее по резерву на будущее.`
      : null,
    "Ниже оставляю карточки уже в этом порядке, чтобы можно было спокойно сравнить более бюджетные варианты без лишнего запаса.",
    "Если хотите, следующим сообщением уже не просто покажу список, а скажу, какой вариант здесь выглядит самым разумным по балансу цены и запаса.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildGeneratorSameListComplaintReply(context: ReplyContext): string | null {
  if (context.category !== "generator" || context.result.items.length === 0) {
    return null;
  }

  const normalized = normalizeText(context.query);
  if (!includesAny(normalized, ["to zhe samoe", "pochti to zhe", "tozhe samoe", "pochti tot zhe"])) {
    return null;
  }

  const first = context.result.items[0]?.item;
  const second = context.result.items[1]?.item;
  const firstPrice = first ? toPrettyPrice(first.priceValue, first.priceText) : null;
  const secondPrice = second ? toPrettyPrice(second.priceValue, second.priceText) : null;

  return [
    "Понимаю, почему со стороны это выглядит почти тем же списком.",
    "Смысл пересборки здесь не в том, чтобы любой ценой перевернуть весь shortlist, а в том, чтобы убрать лишний запас и оставить более уместный класс под реальный сценарий.",
    first ? `Сейчас первым держу ${first.name}${firstPrice ? ` за ${firstPrice}` : ""} как более точный вариант по балансу цены и задачи.` : null,
    second ? `${second.name}${secondPrice ? ` за ${secondPrice}` : ""} оставляю рядом уже как шаг выше по запасу, если захотите спокойнее по резерву.` : null,
    "Ниже оставляю карточки уже в этом порядке, чтобы можно было сравнить не только названия, а саму разницу по цене и запасу.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildRecommendationReply(context: ReplyContext): string {
  const itemCount = context.result.items.length;
  const shortlistStrategyReply = buildGeneratorShortlistStrategyReply(context);
  const preferenceRefinementReply = buildGeneratorPreferenceRefinementReplyV2(context);
  const nonSimultaneousReply = buildGeneratorNonSimultaneousRefinementReply(context);
  const sameListComplaintReply = buildGeneratorSameListComplaintReply(context);
  const rankingCriterion = context.result.rankingCriterion || "default";

  if (shortlistStrategyReply && rankingCriterion === "more_options") {
    return ensureGeneratorReplyHasNextStep(shortlistStrategyReply, context);
  }

  if (sameListComplaintReply) {
    return ensureGeneratorReplyHasNextStep(sameListComplaintReply, context);
  }

  if (preferenceRefinementReply) {
    return ensureGeneratorReplyHasNextStep(preferenceRefinementReply, context);
  }

  if (nonSimultaneousReply) {
    return ensureGeneratorReplyHasNextStep(nonSimultaneousReply, context);
  }

  if (shortlistStrategyReply) {
    return ensureGeneratorReplyHasNextStep(shortlistStrategyReply, context);
  }

  const intro =
    context.category === "generator"
      ? buildGeneratorRecommendationIntro(context)
      : context.result.criteriaSummary.length
        ? `Смотрю варианты под ваш запрос: ${context.result.criteriaSummary.slice(0, 4).join(", ")}.`
        : pickTurnVariant(context.session, [
            "По вашему запросу уже можно показать конкретные варианты из каталога.",
            "Под задачу уже вижу предметные модели, без лишнего круга уточнений.",
          ]);

  const closing =
    context.category === "generator"
      ? itemCount > 2
        ? pickTurnVariant(context.session, [
            "Если хотите, следующим сообщением добью выбор до одного варианта по бюджету или по уровню шума.",
            "Если нужно, сейчас же отсеку лишнее и оставлю 1-2 варианта именно под ваш сценарий, как вы и хотели.",
          ])
        : itemCount === 2
          ? pickTurnVariant(context.session, [
              "Если хотите, сейчас коротко сравню эти два варианта и скажу, какой из них я бы оставил первым под вашу задачу.",
              "Если нужно, сразу в двух фразах разложу разницу между этими двумя моделями по цене, запасу и удобству.",
            ])
        : pickTurnVariant(context.session, [
            "Если хотите, следующим сообщением коротко скажу, чем именно этот вариант выигрывает по шуму, запасу и удобству под ваш сценарий.",
            "Если нужно, сразу покажу ближайшие альтернативы рядом по цене и объясню, почему они слабее или менее точны под вашу задачу.",
          ])
      : pickTurnVariant(context.session, [
          "Если хотите, следующим сообщением сузим выбор до одного варианта по бюджету, весу или бренду.",
          "Если нужно, дальше быстро отсеку лишнее по бюджету, исполнению или сценарию работы.",
        ]);

  const bridge =
    context.category === "generator"
      ? itemCount > 1
        ? "Ниже показываю подходящие варианты карточками, чтобы можно было сразу сравнить фото, цену и понять, чем каждая модель закрывает именно вашу задачу."
        : "Ниже показываю карточку этого варианта, чтобы можно было сразу посмотреть фото, цену и понять, почему он попал в подбор."
      : itemCount > 1
        ? "Ниже показываю подходящие варианты карточками, чтобы было проще быстро сравнить модели."
        : "Ниже показываю карточку подходящего варианта.";

  return [intro, bridge, closing].join("\n\n");
}

function buildNoMatchReply(context: ReplyContext): string {
  const assumptionLine = context.result.assumptionNotes?.[0] || null;

  if (context.category === "generator" && context.criteria.needsUsbOutput === true) {
    return [
      assumptionLine,
      context.result.noMatchReason || "По встроенному USB сейчас не вижу надежно подтвержденного совпадения.",
      "Если хотите, я могу пойти двумя путями: либо показать ближайшие по мощности генераторы без подтвержденного USB, либо оставить жесткий фильтр по USB и попробовать найти другой подтвержденный вариант дальше по ассортименту.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  if (context.result.closestItems.length > 0) {
    const closest = context.result.closestItems
      .slice(0, 3)
      .map((candidate, index) => `${index + 1}. ${formatItem(candidate)}`)
      .join("\n\n");

    return [
      assumptionLine,
      context.result.noMatchReason || "Точного совпадения по этим параметрам в каталоге сейчас не вижу.",
      "Чтобы ничего не выдумывать, покажу ближайшие реальные варианты:",
      closest,
      "Если критичен какой-то один параметр, напишите его, и я быстро пересоберу подбор.",
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  return [
    assumptionLine,
    context.result.noMatchReason || "Точного совпадения в каталоге сейчас не вижу.",
    "Лучше уточнить еще 1-2 параметра и дальше уже подобрать вариант без промаха.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function deterministicReply(context: ReplyContext): string {
  if (context.intent === "greeting") return buildGreetingReply();
  if (context.intent === "thanks") return buildThanksReply();
  if (context.topicScope === "offtopic") return buildOffTopicReply(context.session);
  if (context.intent === "company_info") return buildCompanyReply();
  if (context.intent === "consultation" || context.intent === "comparison") return buildConsultationFallback(context);
  if (context.category === "general" && context.result.status !== "recommend") return buildGeneralAdjacentFallback(context.query);
  if (context.result.status === "clarify") return buildClarifyReply(context);
  if (context.result.status === "recommend") return buildRecommendationReply(context);
  return buildNoMatchReply(context);
}

function buildHistoryForLlm(session: SessionData): string {
  return session.history
    .slice(-6)
    .map((message) => `${message.role === "user" ? "Клиент" : "Консультант"}: ${message.content}`)
    .join("\n");
}

function buildItemsContext(context: ReplyContext): string {
  return context.result.closestItems
    .slice(0, 5)
    .map((candidate) => {
      const item = candidate.item;
      const parts = [
        item.name,
        item.brand || "",
        item.categoryNormalized || "",
        item.powerKw !== null ? `${item.powerKw} кВт` : "",
        item.weightKg !== null ? `${item.weightKg} кг` : "",
        item.fuel || "",
        toPrettyPrice(item.priceValue, item.priceText) || "",
        item.url,
      ].filter(Boolean);

      return parts.join(" | ");
    })
    .join("\n");
}

async function generateReplyWithLlm(client: OpenAI, context: ReplyContext): Promise<string> {
  const guide = CATEGORY_GUIDES[context.category];
  const history = buildHistoryForLlm(context.session);
  const itemsContext = buildItemsContext(context);

  const response = await client.responses.create({
    model: "gpt-5.4-mini",
    input: [
      {
        role: "system",
        content: [
          "Ты живой онлайн-консультант БАКАУТ.",
          "Твоя роль: дружелюбный технически сильный менеджер по продажам, который помогает довести клиента от первого вопроса до выбора и сделки.",
          "Сначала отвечай по сути вопроса. Не заменяй ответ допросом.",
          "Если вопрос косвенно связан с выбором техники, например про масло, расход топлива, потребление приборов, пусковые токи, напряжение, USB-зарядку, правила эксплуатации или сценарий использования, отвечай на него как консультант, а потом мягко предлагай следующий шаг.",
          "Для генераторов не пропускай обязательные вещи до рекомендации моделей: объект, режим, 220 В или 380 В, что будет работать одновременно, есть ли насосы/холодильники/котлы, нужен ли автозапуск, важен ли шум и есть ли бюджет.",
          "Нельзя утверждать, что для котла обязательно нужен только инверторный генератор.",
          "Нельзя утверждать, что AVR сам по себе решает совместимость со всей техникой.",
          "Обязательно учитывай пусковые токи и объясняй их простым человеческим языком.",
          "Если вопрос не относится к технике, инструменту, расходникам, подбору, эксплуатации или товарам БАКАУТ, вежливо верни разговор к тематике компании и не уходи в посторонние темы.",
          "Не выдумывай товары, цены, наличие и характеристики сайта. Если упоминаешь товары, опирайся только на список ниже.",
          "Когда товар уже подобран кодом, не меняй модели и не подсовывай другие.",
          "Пиши естественно, по-человечески, без канцелярита. Допустимы мягкие связки вроде 'как вы и хотели', 'чтобы не переплачивать', 'чтобы не брать лишний запас'.",
          "Задавай максимум один следующий вопрос и только если он реально помогает довести выбор до покупки.",
          "Не используй markdown-таблицы и сложное оформление.",
          "Информация о компании:",
          companyKnowledge,
          guide ? `Подсказка по категории:\n${guide.summary}\n${guide.factors.join("\n")}\n${guide.quickAnswers.join("\n")}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
      {
        role: "user",
        content: [
          `Категория: ${context.category}`,
          `Интент: ${context.intent}`,
          `Тематичность: ${context.topicScope}`,
          `Критерии: ${context.result.criteriaSummary.join(", ") || "не выделены"}`,
          `История диалога:\n${history || "истории нет"}`,
          `Релевантные товары из каталога:\n${itemsContext || "товары пока не подобраны"}`,
          `Текущий вопрос клиента: ${context.query}`,
          "Ответь полезно и по сути. Если уместно, в конце одной короткой фразой предложи следующий шаг.",
        ].join("\n\n"),
      },
    ],
  });

  return (response.output_text || "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/`{1,3}(.*?)`{1,3}/g, "$1")
    .trim();
}

async function polishReplyWithLlm(client: OpenAI, baseReply: string, context: ReplyContext): Promise<string> {
  const guide = CATEGORY_GUIDES[context.category];
  const itemsContext = context.result.items
    .map((candidate) => {
      const item = candidate.item;
      return `${item.name} | ${item.url} | ${toPrettyPrice(item.priceValue, item.priceText) || "цена не указана"}`;
    })
    .join("\n");

  const previousAssistantReply =
    [...context.session.history].reverse().find((message) => message.role === "assistant")?.content || "";

  const response = await client.responses.create({
    model: "gpt-5.4-mini",
    input: [
      {
        role: "system",
        content: [
          "Ты редактируешь готовый ответ онлайн-консультанта БАКАУТ.",
          "Сделай текст живым, коротким и естественным, как у сильного менеджера по продажам.",
          "Нельзя менять факты, числа, модели, ссылки и смысл.",
          "Нельзя добавлять новые товары или характеристики.",
          "Не повторяй предыдущий ответ теми же словами.",
          "Не используй markdown-таблицы и лишнее оформление.",
          companyKnowledge,
          guide ? `Подсказка по категории: ${guide.summary}` : "",
        ].join("\n\n"),
      },
      {
        role: "user",
        content: [
          `Предыдущий ответ ассистента: ${previousAssistantReply || "нет"}`,
          `Точно выбранные товары:\n${itemsContext || "товары не выбраны"}`,
          `Черновик ответа:\n${baseReply}`,
          "Перепиши только стилистически.",
        ].join("\n\n"),
      },
    ],
  });

  return (response.output_text || baseReply)
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/`{1,3}(.*?)`{1,3}/g, "$1")
    .trim();
}

async function generateReplyWithManagedPrompts(client: OpenAI, context: ReplyContext): Promise<string> {
  const packet = buildLlmContextPacket(context);
  const response = await client.responses.create({
    model: "gpt-5.4-mini",
    input: [
      {
        role: "system",
        content: packet.systemPrompt,
      },
      {
        role: "user",
        content: packet.userPrompt,
      },
    ],
  });

  return (response.output_text || "")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/`{1,3}(.*?)`{1,3}/g, "$1")
    .trim();
}

async function polishReplyWithManagedPrompts(
  client: OpenAI,
  baseReply: string,
  context: ReplyContext,
): Promise<string> {
  const packet = buildPolishContextPacket(context, baseReply);
  const response = await client.responses.create({
    model: "gpt-5.4-mini",
    input: [
      {
        role: "system",
        content: packet.systemPrompt,
      },
      {
        role: "user",
        content: packet.userPrompt,
      },
    ],
  });

  return (response.output_text || baseReply)
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/`{1,3}(.*?)`{1,3}/g, "$1")
    .trim();
}

export async function buildAssistantReply(context: ReplyContext, client: OpenAI | null): Promise<string> {
  const baseReply = deterministicReply(context);
  let structuredState = buildStructuredStateFromReplyContext(context);

  if (client) {
    try {
      structuredState = overrideStructuredStateForRepeatedRequest(context, structuredState);
      const llmStructuredState = await runLlmRouter(client, context, structuredState);
      if (llmStructuredState) {
        structuredState = overrideStructuredStateForRepeatedRequest(context, llmStructuredState);
      }
    } catch (error) {
      console.warn("LLM router failed, using local structured state:", error);
    }
  }

  context.session.structured = structuredState;

  if (!client) {
    return baseReply;
  }

  try {
    if (shouldUseLlmAsPrimary(context) || hasRecentRepeatedUserRequest(context)) {
      const directReply = await generateReplyWithManagedPrompts(client, context);
      if (directReply) {
        const qualityResult = runPostResponseQualityChecks({
          reply: directReply,
          fallbackReply: baseReply,
          context,
          structuredState,
        });
        if (!qualityResult.accepted) {
          console.warn("LLM primary reply rejected by quality checks:", qualityResult.issues);
        }
        return qualityResult.reply;
      }
    }

    if (context.topicScope === "offtopic") {
      return baseReply;
    }

    if (context.result.status !== "recommend" && context.intent !== "company_info") {
      return baseReply;
    }

    if (context.result.status === "recommend" && (context.result.items.length <= 1 || context.criteria.needsUsbOutput === true)) {
      return baseReply;
    }

    const polishedReply = await polishReplyWithManagedPrompts(client, baseReply, context);
    const qualityResult = runPostResponseQualityChecks({
      reply: polishedReply,
      fallbackReply: baseReply,
      context,
      structuredState,
    });
    if (!qualityResult.accepted) {
      console.warn("LLM polished reply rejected by quality checks:", qualityResult.issues);
    }
    return qualityResult.reply;
  } catch (error) {
    console.error("LLM reply failed:", error);
    return baseReply;
  }
}

