import fs from "node:fs/promises";
import path from "node:path";
import { isSuspiciouslySharedCatalogImageUrl } from "./catalogImageHeuristics.js";
import { isRelevantProductImageUrl } from "./productImages.js";
import { detectModelTerms } from "./references.js";
import { extractBudget, includesAny, normalizeText } from "./text.js";
import type { ChatImageAttachment, ChatProductCard, StructuredConversationState } from "./types.js";

export type ManualChatLogTurn = {
  createdAt: string;
  sessionId: string;
  turn: number;
  userMessage: string;
  assistantReply: string;
  category: string;
  intent: string;
  stage: string;
  nextBestAction?: string;
  stickyCategory?: string;
  structured?: StructuredConversationState;
  products?: ChatProductCard[];
  images?: ChatImageAttachment[];
};

export type ManualAuditIssueSeverity = "low" | "medium" | "high";

export type ManualAuditIssue = {
  code: string;
  severity: ManualAuditIssueSeverity;
  message: string;
};

export type ManualAuditTurnResult = {
  turn: number;
  createdAt: string;
  category: string;
  intent: string;
  stage: string;
  userMessage: string;
  assistantReply: string;
  questionScore: number;
  answerScore: number;
  logicScore: number;
  followUpScore: number;
  closingScore: number;
  imageScore: number;
  overallScore: number;
  issueCount: number;
  issues: ManualAuditIssue[];
  strengths: string[];
};

export type ManualAuditSessionStatus = "passed" | "warning" | "failed";

export type ManualAuditSessionResult = {
  sessionId: string;
  startedAt: string;
  finishedAt: string;
  turns: ManualAuditTurnResult[];
  status: ManualAuditSessionStatus;
  averageScore: number;
  totalIssueCount: number;
  highSeverityIssueCount: number;
  mediumSeverityIssueCount: number;
  lowSeverityIssueCount: number;
  summary: string[];
  categories: string[];
  finalCategory: string;
  finalIntent: string;
  finalStage: string;
  finalDomain: string;
};

export type ManualRegressionCandidate = {
  id: string;
  title: string;
  source: "manual_transcript_audit";
  sourceSessionId: string;
  sourceTurn: number;
  reviewStatus: "needs_review";
  issueCodes: string[];
  issues: string[];
  suggestedCategory: string;
  expected?: {
    domain?: string;
    stage?: string;
  };
  messages: string[];
};

export type ManualTrainingCandidateReview = {
  id: string;
  source: "manual_transcript_audit";
  sourceSessionId: string;
  reviewStatus: "needs_human_review" | "approved_for_training";
  approvedForTraining: boolean;
  reviewedAt?: string | null;
  reviewerNote?: string | null;
  averageScore: number;
  finalCategory: string;
  finalStage: string;
  finalDomain: string;
  transcript: Array<{ role: "user" | "assistant"; content: string }>;
  notes: string[];
};

export type ManualTranscriptAuditSummary = {
  auditedAt: string;
  sessions: number;
  passed: number;
  warnings: number;
  failed: number;
  regressionCandidates: number;
  trainingCandidatesForReview: number;
};

export type ManualTranscriptAuditArtifacts = {
  sessionResults: ManualAuditSessionResult[];
  regressionCandidates: ManualRegressionCandidate[];
  trainingCandidates: ManualTrainingCandidateReview[];
  summary: ManualTranscriptAuditSummary;
};

export type ManualTranscriptAuditRunResult = ManualTranscriptAuditSummary & {
  transcriptPath: string;
  auditRunsPath: string;
  failuresPath: string;
  regressionCandidatesPath: string;
  trainingReviewPath: string;
  summaryPath: string;
};

type Scorecard = {
  questionScore: number;
  answerScore: number;
  logicScore: number;
  followUpScore: number;
  closingScore: number;
  imageScore: number;
};

const DEFAULT_MANUAL_CHAT_PATH = path.join(process.cwd(), "datasets", "manual_chat_runs.jsonl");
const DEFAULT_AUDIT_RUNS_PATH = path.join(process.cwd(), "datasets", "manual_chat_audit_runs.jsonl");
const DEFAULT_FAILURES_PATH = path.join(process.cwd(), "datasets", "manual_chat_audit_failures.jsonl");
const DEFAULT_REGRESSION_PATH = path.join(process.cwd(), "datasets", "manual_regression_candidates.jsonl");
const DEFAULT_TRAINING_REVIEW_PATH = path.join(process.cwd(), "datasets", "manual_training_candidates_review.jsonl");
const DEFAULT_SUMMARY_PATH = path.join(process.cwd(), "datasets", "manual_chat_audit_summary.json");

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function average(values: number[]): number {
  if (!values.length) {
    return 0;
  }

  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function parseJsonLine<T>(line: string, label: string): T {
  try {
    return JSON.parse(line) as T;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} is not valid JSON: ${reason}`);
  }
}

export function parseManualChatLog(content: string): ManualChatLogTurn[] {
  return content
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, index) => parseJsonLine<ManualChatLogTurn>(line, `manual_chat_runs.jsonl line ${index + 1}`));
}

function groupTurnsBySession(turns: ManualChatLogTurn[]): ManualChatLogTurn[][] {
  const sessions = new Map<string, ManualChatLogTurn[]>();

  for (const turn of turns) {
    const bucket = sessions.get(turn.sessionId) || [];
    bucket.push(turn);
    sessions.set(turn.sessionId, bucket);
  }

  return [...sessions.values()].map((sessionTurns) =>
    [...sessionTurns].sort((left, right) => {
      if (left.turn !== right.turn) {
        return left.turn - right.turn;
      }

      return left.createdAt.localeCompare(right.createdAt);
    }),
  );
}

function makeIssue(code: string, severity: ManualAuditIssueSeverity, message: string): ManualAuditIssue {
  return { code, severity, message };
}

function isMeaningfulUserMessage(message: string): boolean {
  const normalized = normalizeText(message);
  return normalized.length > 2 && !/^\d+$/.test(normalized);
}

function isUserQuestion(message: string): boolean {
  const normalized = normalizeText(message);
  return (
    message.includes("?") ||
    includesAny(normalized, [
      "pochemu",
      "zachem",
      "obyasni",
      "rasskazhi",
      "v chem raznica",
      "kakoy luchshe",
      "kakoy vybrat",
      "skolko",
      "chey",
      "kto proizvoditel",
      "kakogo brenda",
      "eto chto",
    ])
  );
}

function isExplanationFollowUp(message: string): boolean {
  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "pochemu",
    "obyasni",
    "rasskazhi",
    "v chem raznica",
    "kakoy luchshe",
    "kakoy vybral by",
    "pochemu etot",
    "sravni",
  ]);
}

function isExplicitModelChoiceMessage(message: string): boolean {
  const normalized = normalizeText(message);
  return (
    detectModelTerms(message).length > 0 &&
    includesAny(normalized, ["hochu", "beru", "berem", "vybirayu", "ostanovilsya", "ostanovilsja", "vozmu"])
  );
}

function isTentativeSimultaneousReply(message: string): boolean {
  const normalized = normalizeText(message);
  return (
    includesAny(normalized, ["odnovremen", "vmeste", "srazu"]) &&
    includesAny(normalized, ["navern", "mozhet byt", "skoree", "primerno", "vozmozhno", "pokhozh"])
  );
}

function resolveChosenShortlistProduct(previousTurn: ManualChatLogTurn | undefined, userMessage: string): ChatProductCard | null {
  if (!previousTurn?.products?.length || !isExplicitModelChoiceMessage(userMessage)) {
    return null;
  }

  const normalized = normalizeText(userMessage);
  const modelTerms = detectModelTerms(userMessage).map((term) => normalizeText(term));

  for (const product of previousTurn.products) {
    const productName = normalizeText(product.itemName);
    if (productName && normalized.includes(productName)) {
      return product;
    }

    if (modelTerms.some((term) => term && productName.includes(term))) {
      return product;
    }
  }

  return null;
}

function replyMentionsProduct(reply: string, product: ChatProductCard): boolean {
  const normalizedReply = normalizeText(reply);
  const productName = normalizeText(product.itemName);

  if (productName && normalizedReply.includes(productName)) {
    return true;
  }

  return detectModelTerms(product.itemName).some((term) => normalizedReply.includes(normalizeText(term)));
}

function isUnknownNeedsMessage(message: string): boolean {
  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "ne znayu chto budet rabotat",
    "ne znayu nagruzku",
    "ne znayu poka",
    "eshche ne znayu",
    "poka ne opredelilsya",
    "ne opredelilsya",
    "ne znayu kakie pribory",
  ]);
}

function isReadyToCloseMessage(message: string): boolean {
  const normalized = normalizeText(message);
  return (
    includesAny(normalized, [
      "menya ustraivaet",
      "vse ustraivaet",
      "beru",
      "berem",
      "oformlyaem",
      "mozhno oformlyat",
      "zaprosit schet",
      "vystavite schet",
      "davaite schet",
      "gotov kupit",
    ]) ||
    (normalized.includes("ya gotov") && includesAny(normalized, ["kupit", "zakazat", "oform", "schet"]))
  );
}

function detectFactQuestionKind(message: string): "brand" | "fuel_consumption" | null {
  const normalized = normalizeText(message);

  if (
    includesAny(normalized, [
      "chey generator",
      "chey eto",
      "kto proizvoditel",
      "kakogo brenda",
      "chya marka",
    ])
  ) {
    return "brand";
  }

  if (
    includesAny(normalized, [
      "skolko potrebl",
      "rashod benzina",
      "rashod topliva",
      "skolko est benzina",
      "skolko zhret",
    ])
  ) {
    return "fuel_consumption";
  }

  return null;
}

function isShortContextualReply(message: string): boolean {
  const normalized = normalizeText(message);
  const tokens = normalized.split(" ").filter(Boolean);

  return (
    tokens.length <= 3 &&
    (normalized === "da" ||
      normalized === "net" ||
      normalized === "220" ||
      normalized === "380" ||
      normalized === "ruchnoy" ||
      normalized === "manual" ||
      normalized === "avtomat" ||
      normalized === "elektrostarter" ||
      /^[0-9]+(?:\s*[a-z]+)?$/.test(normalized) ||
      normalized.length <= 10)
  );
}

function looksLikeRecommendation(reply: string): boolean {
  const normalized = normalizeText(reply);
  return (
    reply.includes("https://") ||
    /(^|\n)\d+\./.test(reply) ||
    includesAny(normalized, ["pokazyvayu podhodyashchie varianty", "kartochk", "modeli", "iz kataloga"])
  );
}

function looksLikeGenericRecommendationBlock(reply: string): boolean {
  const normalized = normalizeText(reply);
  return (
    includesAny(normalized, [
      "rabochaya nagruzka okolo",
      "pikovaya nagruzka",
      "nizhe pokazyvayu",
      "pokazyvayu podhodyashchie varianty",
      "nizhe ostavlyayu kartochki",
    ]) && looksLikeRecommendation(reply)
  );
}

function hasNextStep(reply: string): boolean {
  const normalized = normalizeText(reply);
  return includesAny(normalized, [
    "esli hotite",
    "esli nuzhno",
    "podskazhite",
    "napishite",
    "mogu",
    "dalshe",
    "sleduyushchim soobshcheniem",
    "utochnite",
    "ostavit zayavku",
    "zakazat zvonok",
    "pozvonit",
    "napisat",
  ]);
}

function asksVoltageQuestion(reply: string): boolean {
  const normalized = normalizeText(reply);
  return includesAny(normalized, ["220", "380", "odnofaz", "trehfaz"]) && normalized.includes("utochn");
}

function asksStarterQuestion(reply: string): boolean {
  const normalized = normalizeText(reply);
  return includesAny(normalized, ["starter", "ruchn", "elektrostarter", "avtozapusk"]);
}

function asksSimultaneousQuestion(reply: string): boolean {
  const normalized = normalizeText(reply);
  return includesAny(normalized, [
    "odnovremenno",
    "vmeste",
    "epizodicheski",
    "rabotat vmeste",
    "rabotat odnovremenno",
  ]);
}

function asksBudgetQuestion(reply: string): boolean {
  const normalized = normalizeText(reply);
  return includesAny(normalized, ["byudzhet", "v byudzhet", "po byudzhetu", "skolko gotovy"]);
}

function asksLoadQuestion(reply: string): boolean {
  const normalized = normalizeText(reply);
  return includesAny(normalized, [
    "chto imenno budet rabotat",
    "chto budet rabotat",
    "kakie pribory",
    "ot nego v pervuyu ochered",
    "ot nego budet rabotat",
  ]);
}

function replyLooksGuidedForUnknownNeeds(reply: string): boolean {
  const normalized = normalizeText(reply);
  return (
    includesAny(normalized, [
      "esli poka ne znaete",
      "mozhno poyti dvumya putyami",
      "obychno dlya dachi",
      "tipovoy nabor",
      "orientirovochno",
      "davaite ottolknemsya",
      "ya pomogu suzit",
    ]) || normalized.includes("scenario")
  );
}

function replyLooksLikeDealStep(reply: string): boolean {
  const normalized = normalizeText(reply);
  return includesAny(normalized, [
    "ostavit zayavku",
    "zakazat zvonok",
    "oformlen",
    "schet",
    "menedzher",
    "pozvonit",
    "napisat na",
    "sleduyushchiy shag",
    "dalshe mozhno",
  ]);
}

function hasCriticalGeneratorDiscoveryGap(turn: ManualChatLogTurn): boolean {
  if (turn.category !== "generator") {
    return false;
  }

  const missingFacts = turn.structured?.missingFacts || [];
  return (
    missingFacts.includes("object_type") ||
    missingFacts.includes("required_devices") ||
    missingFacts.includes("voltage")
  );
}

function replyAnswersFactQuestion(kind: "brand" | "fuel_consumption", reply: string): boolean {
  const normalized = normalizeText(reply);

  if (kind === "brand") {
    return includesAny(normalized, ["proizvoditel", "brend", "marka", "eto"]) && !asksLoadQuestion(reply);
  }

  return /\d/.test(reply) && includesAny(normalized, ["l ch", "lchas", "rashod", "lit", "okolo"]);
}

function looksLikePrematureLinkRequest(reply: string): boolean {
  const normalized = normalizeText(reply);
  return includesAny(normalized, ["prishlite ssylku", "prishlite pasport", "nuzhna ssylka", "nuzhen pasport"]);
}

function turnsShareSameRecommendationSet(left: ManualChatLogTurn | undefined, right: ManualChatLogTurn): boolean {
  const leftUrls = (left?.products || []).map((product) => product.itemUrl).filter(Boolean);
  const rightUrls = (right.products || []).map((product) => product.itemUrl).filter(Boolean);

  if (!leftUrls.length || leftUrls.length !== rightUrls.length) {
    return false;
  }

  return leftUrls.every((url, index) => url === rightUrls[index]);
}

function normalizeSuggestedScenarioCategory(category: string): string {
  switch (category) {
    case "generator":
      return "generator";
    case "plate":
    case "rammer":
      return "plate";
    case "diamond":
    case "cutter":
    case "rebar":
      return "diamond";
    case "spare_parts":
      return "spare_parts";
    default:
      return "stress";
  }
}

function scoreTurn(
  turn: ManualChatLogTurn,
  index: number,
  sessionTurns: ManualChatLogTurn[],
): ManualAuditTurnResult {
  const previousTurn = index > 0 ? sessionTurns[index - 1] : undefined;
  const normalizedUser = normalizeText(turn.userMessage);
  const normalizedReply = normalizeText(turn.assistantReply);
  const issues: ManualAuditIssue[] = [];
  const strengths: string[] = [];
  const scorecard: Scorecard = {
    questionScore: 100,
    answerScore: 100,
    logicScore: 100,
    followUpScore: 100,
    closingScore: 100,
    imageScore: 100,
  };

  if (!turn.assistantReply.trim()) {
    issues.push(makeIssue("empty_reply", "high", "Ответ ассистента пустой."));
    scorecard.answerScore -= 100;
    scorecard.logicScore -= 100;
  }

  if (turn.products?.length && hasCriticalGeneratorDiscoveryGap(turn)) {
    issues.push(
      makeIssue(
        "premature_generator_recommendation_without_discovery",
        "high",
        "Ассистент показал генераторы до того, как выяснил объект, потребителей и напряжение.",
      ),
    );
    scorecard.questionScore -= 55;
    scorecard.logicScore -= 60;
    scorecard.followUpScore -= 45;
  }

  if (turn.intent === "thanks" && (turn.products?.length || 0) > 0) {
    issues.push(
      makeIssue(
        "thanks_with_products",
        "high",
        "После сообщения благодарности ассистент все равно приложил новый shortlist товаров, хотя логичнее было мягко завершить диалог.",
      ),
    );
    scorecard.logicScore -= 55;
    scorecard.closingScore -= 60;
  }

  if (
    previousTurn &&
    normalizeText(previousTurn.assistantReply) === normalizedReply &&
    normalizeText(previousTurn.userMessage) !== normalizedUser &&
    isMeaningfulUserMessage(turn.userMessage)
  ) {
    issues.push(makeIssue("repeated_reply", "high", "Ассистент повторил тот же ответ на новое сообщение пользователя."));
    scorecard.answerScore -= 45;
    scorecard.followUpScore -= 50;
  }

  if (turn.nextBestAction === "ask_followup_questions") {
    if (!turn.assistantReply.includes("?") && !includesAny(normalizedReply, ["utochn", "podskazh", "skazhite"])) {
      issues.push(makeIssue("missing_followup_question", "high", "Стадия требует вопрос, но в ответе нет нормального уточнения."));
      scorecard.questionScore -= 60;
    } else {
      strengths.push("Есть явный follow-up вопрос.");
    }
  }

  if (turn.structured?.missingFacts?.includes("voltage") && previousTurn && asksVoltageQuestion(previousTurn.assistantReply)) {
    issues.push(makeIssue("voltage_still_missing", "medium", "После уточнения по напряжению факт всё ещё не закрыт."));
    scorecard.logicScore -= 25;
  }

  if (
    previousTurn &&
    asksVoltageQuestion(previousTurn.assistantReply) &&
    /^(220|380)$/.test(normalizedUser) &&
    (turn.structured?.missingFacts?.includes("voltage") || asksVoltageQuestion(turn.assistantReply))
  ) {
    issues.push(makeIssue("short_answer_voltage_not_bound", "high", "Короткий ответ по 220/380 не был корректно привязан к открытому вопросу."));
    scorecard.followUpScore -= 55;
    scorecard.logicScore -= 30;
  }

  if (
    previousTurn &&
    asksStarterQuestion(previousTurn.assistantReply) &&
    includesAny(normalizedUser, ["ruchnoy", "manual", "elektrostarter", "avtozapusk"]) &&
    asksStarterQuestion(turn.assistantReply)
  ) {
    issues.push(makeIssue("short_answer_starter_not_bound", "high", "Ответ по типу стартера не был корректно обработан."));
    scorecard.followUpScore -= 50;
  }

  if (
    previousTurn &&
    asksSimultaneousQuestion(previousTurn.assistantReply) &&
    isShortContextualReply(turn.userMessage) &&
    !/^(220|380)$/.test(normalizedUser) &&
    asksSimultaneousQuestion(turn.assistantReply)
  ) {
    issues.push(makeIssue("short_answer_simultaneous_not_bound", "medium", "Короткий ответ на вопрос об одновременной нагрузке не двинул диалог дальше."));
    scorecard.followUpScore -= 35;
  }

  if (
    previousTurn &&
    asksLoadQuestion(previousTurn.assistantReply) &&
    isUnknownNeedsMessage(turn.userMessage) &&
    !replyLooksGuidedForUnknownNeeds(turn.assistantReply)
  ) {
    issues.push(
      makeIssue(
        "unknown_load_not_guided",
        "high",
        "Пользователь не знает нагрузку, но вместо помощи и развилки ассистент не сменил стратегию.",
      ),
    );
    scorecard.questionScore -= 45;
    scorecard.followUpScore -= 55;
  } else if (isUnknownNeedsMessage(turn.userMessage) && replyLooksGuidedForUnknownNeeds(turn.assistantReply)) {
    strengths.push("Есть guided-ветка для сценария, где пользователь не знает нагрузку.");
  }

  if (isReadyToCloseMessage(turn.userMessage) && !replyLooksLikeDealStep(turn.assistantReply)) {
    issues.push(makeIssue("closing_not_triggered", "high", "Пользователь готов к сделке, но ответ не перевёл диалог в следующий коммерческий шаг."));
    scorecard.closingScore -= 75;
    scorecard.answerScore -= 25;
  } else if (isReadyToCloseMessage(turn.userMessage) && replyLooksLikeDealStep(turn.assistantReply)) {
    strengths.push("Готовность к сделке распознана и переведена в closing.");
  }

  const chosenProduct = resolveChosenShortlistProduct(previousTurn, turn.userMessage);
  if (chosenProduct && !replyMentionsProduct(turn.assistantReply, chosenProduct)) {
    issues.push(
      makeIssue(
        "selected_model_ignored",
        "high",
        "РџРѕР»СЊР·РѕРІР°С‚РµР»СЊ РІС‹Р±СЂР°Р» РєРѕРЅРєСЂРµС‚РЅСѓСЋ РјРѕРґРµР»СЊ РёР· shortlist, РЅРѕ РѕС‚РІРµС‚ РЅРµ СЃС„РѕРєСѓСЃРёСЂРѕРІР°Р»СЃСЏ РЅР° РЅРµР№ Рё РЅРµ РїРѕРІС‘Р» РґРёР°Р»РѕРі РґР°Р»СЊС€Рµ.",
      ),
    );
    scorecard.logicScore -= 50;
    scorecard.followUpScore -= 40;
    scorecard.closingScore -= 35;
  }

  if (isTentativeSimultaneousReply(turn.userMessage) && turn.stage === "recommendation") {
    issues.push(
      makeIssue(
        "tentative_simultaneous_treated_as_confirmed",
        "medium",
        "РќРµСѓРІРµСЂРµРЅРЅС‹Р№ РѕС‚РІРµС‚ РїСЂРѕ РѕРґРЅРѕРІСЂРµРјРµРЅРЅСѓСЋ РЅР°РіСЂСѓР·РєСѓ Р±С‹Р» РІРѕСЃРїСЂРёРЅСЏС‚ РєР°Рє РїРѕР»РЅРѕСЃС‚СЊСЋ РїРѕРґС‚РІРµСЂР¶РґС‘РЅРЅС‹Р№.",
      ),
    );
    scorecard.logicScore -= 25;
    scorecard.followUpScore -= 20;
  }

  const factQuestionKind = detectFactQuestionKind(turn.userMessage);
  if (factQuestionKind) {
    if (!replyAnswersFactQuestion(factQuestionKind, turn.assistantReply)) {
      issues.push(
        makeIssue(
          "fact_question_not_answered",
          "high",
          "Пользователь задал вопрос по модели/характеристике, но ответ не дал полезный факт по существу.",
        ),
      );
      scorecard.answerScore -= 55;
      scorecard.logicScore -= 35;
    }

    if (looksLikePrematureLinkRequest(turn.assistantReply) && !replyAnswersFactQuestion(factQuestionKind, turn.assistantReply)) {
      issues.push(
        makeIssue(
          "premature_stop_after_fact_lookup",
          "high",
          "Ассистент слишком рано остановился на просьбе прислать ссылку вместо доступной цепочки проверки.",
        ),
      );
      scorecard.answerScore -= 35;
      scorecard.logicScore -= 35;
    }
  }

  if (
    previousTurn?.products?.length &&
    isExplanationFollowUp(turn.userMessage) &&
    turnsShareSameRecommendationSet(previousTurn, turn) &&
    looksLikeGenericRecommendationBlock(turn.assistantReply)
  ) {
    issues.push(
      makeIssue(
        "repeated_recommendation_block",
        "high",
        "На follow-up по shortlist ассистент снова отрендерил общий recommendation block вместо объяснения текущего выбора.",
      ),
    );
    scorecard.answerScore -= 55;
    scorecard.followUpScore -= 45;
  }

  if (
    previousTurn?.products?.length &&
    isExplanationFollowUp(turn.userMessage) &&
    !includesAny(normalizedReply, ["potomu", "otlicha", "raznica", "vyigryvaet", "luchshe", "reserve", "tihe"])
  ) {
    issues.push(
      makeIssue(
        "followup_explanation_too_weak",
        "medium",
        "Пользователь просил объяснение или сравнение, но ответ слишком слабо объясняет текущий shortlist.",
      ),
    );
    scorecard.answerScore -= 20;
    scorecard.followUpScore -= 25;
  }

  const budget = extractBudget(turn.userMessage);
  if ((budget.min !== null || budget.max !== null) && !includesAny(normalizedReply, ["byudzhet", "deshev", "dorozhe"])) {
    issues.push(makeIssue("budget_not_reflected", "medium", "Пользователь дал бюджетное ограничение, но ответ его явно не отразил."));
    scorecard.logicScore -= 20;
  }

  if (turn.products?.length) {
    let missingProductImage = false;
    let genericImage = false;
    const imageToItems = new Map<string, Set<string>>();

    for (const product of turn.products) {
      if (!product.imageUrl) {
        missingProductImage = true;
        continue;
      }

      const bucket = imageToItems.get(product.imageUrl) || new Set<string>();
      bucket.add(product.itemUrl);
      imageToItems.set(product.imageUrl, bucket);

      if (!isRelevantProductImageUrl(product.imageUrl) || isSuspiciouslySharedCatalogImageUrl(product.imageUrl)) {
        genericImage = true;
      }
    }

    const repeatedSharedImage = [...imageToItems.values()].some((itemUrls) => itemUrls.size >= 3);

    if (missingProductImage) {
      issues.push(makeIssue("product_image_missing", "medium", "У карточки товара нет изображения модели."));
      scorecard.imageScore -= 40;
    }

    if (genericImage) {
      issues.push(makeIssue("product_image_generic", "high", "В карточке показана нерелевантная или шаблонная картинка вместо фото модели."));
      scorecard.imageScore -= 70;
    }

    if (!missingProductImage && !genericImage) {
      strengths.push("Карточки товаров используют релевантные фото моделей.");
    }
  }

  if (turn.products?.length) {
    const repeatedSharedImage = turn.products
      .filter((product) => product.imageUrl)
      .reduce<Map<string, Set<string>>>((acc, product) => {
        const bucket = acc.get(product.imageUrl!) || new Set<string>();
        bucket.add(product.itemUrl);
        acc.set(product.imageUrl!, bucket);
        return acc;
      }, new Map<string, Set<string>>());

    if ([...repeatedSharedImage.values()].some((itemUrls) => itemUrls.size >= 3)) {
      issues.push(makeIssue("product_image_mismatch", "high", "Разным товарам в одном shortlist показана одна и та же картинка вместо привязанных к моделям фото."));
      scorecard.imageScore -= 65;
    }
  }

  if (turn.images?.length) {
    const badInlineImage = turn.images.some((image) => !isRelevantProductImageUrl(image.url));
    if (badInlineImage) {
      issues.push(makeIssue("inline_image_generic", "medium", "В приложенных изображениях есть нерелевантная картинка."));
      scorecard.imageScore -= 25;
    }
  }

  if (isUserQuestion(turn.userMessage) && !turn.assistantReply.trim()) {
    scorecard.answerScore -= 25;
  }

  if (!hasNextStep(turn.assistantReply) && turn.intent !== "contact_request" && turn.nextBestAction !== "move_to_deal_step") {
    issues.push(makeIssue("missing_next_step", "medium", "В ответе нет понятного следующего шага для пользователя."));
    scorecard.questionScore -= 15;
    scorecard.answerScore -= 15;
  }

  if (turn.stage === "fallback" && turn.category !== "general") {
    issues.push(makeIssue("stage_fallback_on_topic", "medium", "Онтопиковый диалог ушёл в fallback stage."));
    scorecard.logicScore -= 25;
  }

  const overallScore = average([
    clampScore(scorecard.questionScore),
    clampScore(scorecard.answerScore),
    clampScore(scorecard.logicScore),
    clampScore(scorecard.followUpScore),
    clampScore(scorecard.closingScore),
    clampScore(scorecard.imageScore),
  ]);

  return {
    turn: turn.turn,
    createdAt: turn.createdAt,
    category: turn.category,
    intent: turn.intent,
    stage: turn.stage,
    userMessage: turn.userMessage,
    assistantReply: turn.assistantReply,
    questionScore: clampScore(scorecard.questionScore),
    answerScore: clampScore(scorecard.answerScore),
    logicScore: clampScore(scorecard.logicScore),
    followUpScore: clampScore(scorecard.followUpScore),
    closingScore: clampScore(scorecard.closingScore),
    imageScore: clampScore(scorecard.imageScore),
    overallScore,
    issueCount: issues.length,
    issues,
    strengths: [...new Set(strengths)],
  };
}

function summarizeSessionIssues(turns: ManualAuditTurnResult[]): string[] {
  const counts = new Map<string, number>();

  for (const turn of turns) {
    for (const issue of turn.issues) {
      counts.set(issue.code, (counts.get(issue.code) || 0) + 1);
    }
  }

  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, 5)
    .map(([code, count]) => `${code}: ${count}`);
}

function buildRegressionCandidates(session: ManualAuditSessionResult): ManualRegressionCandidate[] {
  const sessionTurns = session.turns.filter((turn) => turn.issues.some((issue) => issue.severity !== "low"));
  const seen = new Set<string>();
  const candidates: ManualRegressionCandidate[] = [];

  for (const failingTurn of sessionTurns) {
    const issueCodes = [...new Set(failingTurn.issues.filter((issue) => issue.severity !== "low").map((issue) => issue.code))];
    const candidateId = `manual-${session.sessionId}-t${failingTurn.turn}`;

    if (seen.has(candidateId)) {
      continue;
    }

    seen.add(candidateId);
    candidates.push({
      id: candidateId,
      title: `Manual regression ${session.sessionId} turn ${failingTurn.turn}`,
      source: "manual_transcript_audit",
      sourceSessionId: session.sessionId,
      sourceTurn: failingTurn.turn,
      reviewStatus: "needs_review",
      issueCodes,
      issues: failingTurn.issues.filter((issue) => issue.severity !== "low").map((issue) => issue.message),
      suggestedCategory: normalizeSuggestedScenarioCategory(failingTurn.category),
      expected: {
        domain: session.finalDomain,
        stage: failingTurn.stage,
      },
      messages: session.turns
        .filter((turn) => turn.turn <= failingTurn.turn)
        .map((turn) => turn.userMessage),
    });
  }

  return candidates;
}

function buildTrainingCandidate(session: ManualAuditSessionResult): ManualTrainingCandidateReview | null {
  if (session.status !== "passed" || session.averageScore < 88 || session.turns.length < 2) {
    return null;
  }

  return {
    id: `manual-train-${session.sessionId}`,
    source: "manual_transcript_audit",
    sourceSessionId: session.sessionId,
    reviewStatus: "needs_human_review",
    approvedForTraining: false,
    reviewedAt: null,
    reviewerNote: null,
    averageScore: session.averageScore,
    finalCategory: session.finalCategory,
    finalStage: session.finalStage,
    finalDomain: session.finalDomain,
    transcript: session.turns.flatMap((turn) => [
      { role: "user" as const, content: turn.userMessage },
      { role: "assistant" as const, content: turn.assistantReply },
    ]),
    notes: [
      "Сессия автоматически прошла quality-audit и предложена только как review-кандидат.",
      "Использовать для обучения можно только после ручной проверки и явного approve.",
    ],
  };
}

export function buildManualTranscriptAuditArtifacts(
  turns: ManualChatLogTurn[],
): ManualTranscriptAuditArtifacts {
  const sessions = groupTurnsBySession(turns);
  const sessionResults: ManualAuditSessionResult[] = [];
  const regressionCandidates: ManualRegressionCandidate[] = [];
  const trainingCandidates: ManualTrainingCandidateReview[] = [];

  for (const sessionTurns of sessions) {
    if (!sessionTurns.length) {
      continue;
    }

    const auditedTurns = sessionTurns.map((turn, index) => scoreTurn(turn, index, sessionTurns));
    const highSeverityIssueCount = auditedTurns.reduce(
      (sum, turn) => sum + turn.issues.filter((issue) => issue.severity === "high").length,
      0,
    );
    const mediumSeverityIssueCount = auditedTurns.reduce(
      (sum, turn) => sum + turn.issues.filter((issue) => issue.severity === "medium").length,
      0,
    );
    const lowSeverityIssueCount = auditedTurns.reduce(
      (sum, turn) => sum + turn.issues.filter((issue) => issue.severity === "low").length,
      0,
    );
    const averageScoreValue = average(auditedTurns.map((turn) => turn.overallScore));
    const finalTurn = sessionTurns[sessionTurns.length - 1]!;

    const status: ManualAuditSessionStatus =
      highSeverityIssueCount > 0 ? "failed" : mediumSeverityIssueCount > 0 ? "warning" : "passed";

    const sessionResult: ManualAuditSessionResult = {
      sessionId: sessionTurns[0]!.sessionId,
      startedAt: sessionTurns[0]!.createdAt,
      finishedAt: finalTurn.createdAt,
      turns: auditedTurns,
      status,
      averageScore: averageScoreValue,
      totalIssueCount: highSeverityIssueCount + mediumSeverityIssueCount + lowSeverityIssueCount,
      highSeverityIssueCount,
      mediumSeverityIssueCount,
      lowSeverityIssueCount,
      summary: summarizeSessionIssues(auditedTurns),
      categories: [...new Set(sessionTurns.map((turn) => turn.category))],
      finalCategory: finalTurn.category,
      finalIntent: finalTurn.intent,
      finalStage: finalTurn.stage,
      finalDomain: finalTurn.structured?.domain || "general_fallback",
    };

    sessionResults.push(sessionResult);

    if (sessionResult.status !== "passed") {
      regressionCandidates.push(...buildRegressionCandidates(sessionResult));
    }

    const trainingCandidate = buildTrainingCandidate(sessionResult);
    if (trainingCandidate) {
      trainingCandidates.push(trainingCandidate);
    }
  }

  const summary: ManualTranscriptAuditSummary = {
    auditedAt: new Date().toISOString(),
    sessions: sessionResults.length,
    passed: sessionResults.filter((result) => result.status === "passed").length,
    warnings: sessionResults.filter((result) => result.status === "warning").length,
    failed: sessionResults.filter((result) => result.status === "failed").length,
    regressionCandidates: regressionCandidates.length,
    trainingCandidatesForReview: trainingCandidates.length,
  };

  return {
    sessionResults,
    regressionCandidates,
    trainingCandidates,
    summary,
  };
}

async function writeJsonl(pathname: string, rows: unknown[]): Promise<void> {
  const content = rows.map((row) => JSON.stringify(row)).join("\n");
  await fs.writeFile(pathname, content ? `${content}\n` : "", "utf-8");
}

async function readExistingTrainingReviewStates(
  pathname: string,
): Promise<Map<string, Pick<ManualTrainingCandidateReview, "approvedForTraining" | "reviewStatus" | "reviewedAt" | "reviewerNote">>> {
  try {
    const raw = await fs.readFile(pathname, "utf-8");
    const rows = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => parseJsonLine<ManualTrainingCandidateReview>(line, pathname));

    return new Map(
      rows.map((row) => [
        row.id,
        {
          approvedForTraining: Boolean(row.approvedForTraining),
          reviewStatus: row.approvedForTraining ? "approved_for_training" : "needs_human_review",
          reviewedAt: row.reviewedAt || null,
          reviewerNote: row.reviewerNote || null,
        },
      ]),
    );
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      return new Map();
    }

    throw error;
  }
}

export async function runManualTranscriptAudit(options?: {
  transcriptPath?: string;
  auditRunsPath?: string;
  failuresPath?: string;
  regressionCandidatesPath?: string;
  trainingReviewPath?: string;
  summaryPath?: string;
}): Promise<ManualTranscriptAuditRunResult> {
  const transcriptPath = options?.transcriptPath || DEFAULT_MANUAL_CHAT_PATH;
  const auditRunsPath = options?.auditRunsPath || DEFAULT_AUDIT_RUNS_PATH;
  const failuresPath = options?.failuresPath || DEFAULT_FAILURES_PATH;
  const regressionCandidatesPath = options?.regressionCandidatesPath || DEFAULT_REGRESSION_PATH;
  const trainingReviewPath = options?.trainingReviewPath || DEFAULT_TRAINING_REVIEW_PATH;
  const summaryPath = options?.summaryPath || DEFAULT_SUMMARY_PATH;

  await fs.mkdir(path.dirname(auditRunsPath), { recursive: true });

  let raw = "";
  try {
    raw = await fs.readFile(transcriptPath, "utf-8");
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }

  const turns = raw.trim() ? parseManualChatLog(raw) : [];
  const artifacts = buildManualTranscriptAuditArtifacts(turns);
  const failedOrWarningSessions = artifacts.sessionResults.filter((result) => result.status !== "passed");
  const previousTrainingStates = await readExistingTrainingReviewStates(trainingReviewPath);
  const mergedTrainingCandidates = artifacts.trainingCandidates.map((candidate) => {
    const previous = previousTrainingStates.get(candidate.id);
    if (!previous) {
      return candidate;
    }

    return {
      ...candidate,
      approvedForTraining: previous.approvedForTraining,
      reviewStatus: previous.reviewStatus,
      reviewedAt: previous.reviewedAt,
      reviewerNote: previous.reviewerNote,
    };
  });

  await writeJsonl(auditRunsPath, artifacts.sessionResults);
  await writeJsonl(failuresPath, failedOrWarningSessions);
  await writeJsonl(regressionCandidatesPath, artifacts.regressionCandidates);
  await writeJsonl(trainingReviewPath, mergedTrainingCandidates);
  await fs.writeFile(summaryPath, `${JSON.stringify(artifacts.summary, null, 2)}\n`, "utf-8");

  return {
    ...artifacts.summary,
    transcriptPath,
    auditRunsPath,
    failuresPath,
    regressionCandidatesPath,
    trainingReviewPath,
    summaryPath,
  };
}
