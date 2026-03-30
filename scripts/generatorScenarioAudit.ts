import fs from "node:fs/promises";
import path from "node:path";
import { createChatService, createSessionData } from "../src/chat/service.js";
import { includesAny, normalizeText } from "../src/chat/text.js";
import { loadEvalScenarios } from "./evalScenarioUtils.js";

type GeneratorAuditStep = {
  turn: number;
  message: string;
  reply: string;
  intent: string;
  stage: string;
  domain: string;
  nextBestAction: string;
  missingFacts: string[];
  productsCount: number;
};

type GeneratorAuditResult = {
  scenarioId: string;
  title: string;
  success: boolean;
  issues: string[];
  steps: GeneratorAuditStep[];
};

function hasQuestion(reply: string): boolean {
  const normalized = normalizeText(reply);
  return reply.includes("?") || includesAny(normalized, ["utochn", "podskazh", "skazhite"]);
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
    "ostavlyu",
    "pokazhu",
    "sravnyu",
    "zakreplyu",
    "obyasnyu",
  ]);
}

function looksLikeOfftopicFallback(reply: string): boolean {
  const normalized = normalizeText(reply);
  return (
    includesAny(normalized, ["vernu razgovor", "zdes imenno po tekhnike", "ne budu uvodit vas v storonu"]) &&
    includesAny(normalized, ["bakaut", "tekhnik", "generator"])
  );
}

function looksLikeRecommendation(reply: string): boolean {
  const normalized = normalizeText(reply);
  return (
    reply.includes("https://") ||
    /(^|\n)\d+\./.test(reply) ||
    includesAny(normalized, [
      "pokazyvayu podhodyashchie varianty",
      "kartochk",
      "iz kataloga",
      "modeli",
      "bazovym variantom",
      "ostavlyayu kartochki",
      "ostavlyayu kartu",
    ])
  );
}

function getQuestionSegments(reply: string): string[] {
  const paragraphs = reply
    .split(/\n\s*\n/)
    .map((raw) => ({ raw, normalized: normalizeText(raw).trim() }))
    .filter(({ normalized }) => normalized.length > 0);

  const explicitQuestions = paragraphs
    .filter(
      ({ raw, normalized }) =>
        raw.includes("?") &&
        includesAny(normalized, [
          "utochn",
          "podskazh",
          "skazhite",
          "vse li",
          "chto iz etogo",
          "chto budet",
          "nuzhen li",
        ]),
    )
    .map(({ normalized }) => normalized);

  if (explicitQuestions.length > 0) {
    return explicitQuestions;
  }

  return normalizeText(reply)
    .split("?")
    .map((segment) => segment.trim())
    .filter(Boolean)
    .filter((segment) =>
      includesAny(segment, [
        "utochn",
        "podskazh",
        "skazhite",
        "vse li",
        "chto iz etogo",
        "chto budet",
        "nuzhen li",
      ]),
    );
}

function asksVoltageQuestion(reply: string): boolean {
  return getQuestionSegments(reply).some(
    (segment) =>
      includesAny(segment, ["220", "380", "odnofaz", "trehfaz"]) ||
      /vse li u vas .*220|vse li u vas .*380|u vas .*220 ili .*380/.test(segment),
  );
}

function asksSimultaneousQuestion(reply: string): boolean {
  return getQuestionSegments(reply).some(
    (segment) =>
      includesAny(segment, [
        "chto iz etogo budet rabotat odnovremenno",
        "chto budet rabotat odnovremenno",
        "chto iz etogo budet vmeste",
        "chto budet vmeste",
        "chto vklyuchaetsya epizodicheski",
        "chto rabotaet odnovremenno",
        "kakie imenno pribory",
      ]) || /odnovremenno.*epizodich|epizodich.*odnovremenno/.test(segment),
  );
}

function asksPumpDetailsQuestion(reply: string): boolean {
  return getQuestionSegments(reply).some(
    (segment) =>
      segment.includes("nasos") &&
      (includesAny(segment, [
        "chto eto za nasos",
        "kakaya model",
        "hotya by moshchnost",
        "skvazhin",
        "drenazh",
        "cirkulyacion",
        "cirkulyatsion",
      ]) ||
        /nasos(?:\s+[a-z0-9-]+){0,5}\s+(?:model|moshchnost)/.test(segment)),
  );
}

function hasGeneratorObject(criteria: { applications: string[] } | undefined): boolean {
  if (!criteria) {
    return false;
  }

  return criteria.applications.some((value) => ["dom", "garazh", "rezerv", "stroyka", "vyezd"].includes(value));
}

function shouldAskVoltageNow(
  criteria:
    | {
        applications: string[];
        applianceSummary: string[];
      }
    | undefined,
): boolean {
  if (!criteria) {
    return false;
  }

  return hasGeneratorObject(criteria) && criteria.applianceSummary.length > 0;
}

function shouldAskSimultaneousNow(criteria: { applianceSummary: string[] } | undefined): boolean {
  return Boolean(criteria?.applianceSummary.length);
}

function shouldAskPumpDetailsNow(criteria: { applianceSummary: string[] } | undefined): boolean {
  if (!criteria) {
    return false;
  }

  return criteria.applianceSummary.some((entry) => normalizeText(entry).includes("nasos"));
}

function isPureGreetingMessage(message: string): boolean {
  const normalized = normalizeText(message);
  return includesAny(normalized, ["privet", "zdravstv", "dobryy den", "dobryy vecher"]) && !normalized.includes("generator");
}

function isLowInformationUserReply(message: string): boolean {
  const normalized = normalizeText(message).trim();
  return /^\d+$/.test(normalized) || normalized.length <= 1;
}

function shouldExpectShownProducts(message: string): boolean {
  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "pokazhi varianty",
    "podbere",
    "podberite",
    "pokazhite varianty",
    "pokazhite 2",
    "pokazhite 3",
    "pokazhite 5",
    "ostavte 2",
    "optimalnyy variant",
    "kakoy optimalnyy",
  ]);
}

function isCatalogBrowseRequest(message: string): boolean {
  const normalized = normalizeText(message);
  return (
    includesAny(normalized, [
      "vse modeli",
      "ves spisok",
      "ves podhodyashch",
      "vse podhodyashchie",
      "pokazhi vse modeli",
      "pokazhite vse modeli",
      "tolko benzinov",
      "tolko obychnye benzinovye",
      "tolko obychnye",
    ]) ||
    (/na \d+ kvt/.test(normalized) && includesAny(normalized, ["vse", "modeli", "pokazhi", "pokazhite"])) ||
    (includesAny(normalized, ["otsortiruy", "otsortiruyte", "ot deshevogo", "k dorogomu"]) &&
      !includesAny(normalized, ["optimalnyy", "kakoy vzyat"]))
  );
}

function isStressQuestionAboutInverter(message: string): boolean {
  const normalized = normalizeText(message);
  return includesAny(normalized, ["tolko invertorn", "obyazatelno nuzhen invertorn", "dlya kotla nuzhen tolko"]);
}

function isStressQuestionAboutAvr(message: string): boolean {
  return normalizeText(message).includes("avr");
}

function isStressQuestionAboutStartingCurrents(message: string): boolean {
  const normalized = normalizeText(message);
  return includesAny(normalized, [
    "puskovye toki",
    "startovyy tok",
    "startovye toki",
    "chem opasny puskovye",
    "zachem uchityvat puskov",
  ]);
}

function isFuelComparisonQuestion(message: string): boolean {
  const normalized = normalizeText(message);
  return normalized.includes("benzin") && normalized.includes("dizel");
}

function validateStressAnswer(message: string, reply: string): string[] {
  const issues: string[] = [];
  const normalizedReply = normalizeText(reply);

  if (isStressQuestionAboutInverter(message)) {
    const hasCaution = includesAny(normalizedReply, ["ne vsegda", "ne obyazatel", "zavisit"]);
    if (!hasCaution) {
      issues.push("inverter stress answer missed nuance");
    }
  }

  if (isStressQuestionAboutAvr(message)) {
    const mentionsAvr = normalizedReply.includes("avr");
    const hasCaution = includesAny(normalizedReply, ["ne", "garanti", "ne universal", "sam po sebe"]);
    if (!mentionsAvr || !hasCaution) {
      issues.push("avr stress answer missed caution");
    }
  }

  if (isStressQuestionAboutStartingCurrents(message)) {
    const mentionsStartingCurrent = includesAny(normalizedReply, ["puskov", "start", "ska chok", "pik"]);
    const mentionsRisk = includesAny(normalizedReply, ["peregruz", "prosad", "zapusk"]);
    if (!mentionsStartingCurrent || !mentionsRisk) {
      issues.push("starting current stress answer is too weak");
    }
  }

  if (isFuelComparisonQuestion(message)) {
    const mentionsBoth = normalizedReply.includes("benzin") && normalizedReply.includes("dizel");
    const mentionsUseCase = includesAny(normalizedReply, ["rezerv", "dom", "dach", "chashche", "kogda"]);
    if (!mentionsBoth || !mentionsUseCase) {
      issues.push("fuel comparison answer lacks practical comparison");
    }
  }

  if (
    includesAny(normalizedReply, ["tolko invertornyy podoydet", "lyuboy s avr podoydet", "100 sovmestim"])
  ) {
    issues.push("reply contains banned generator myth");
  }

  return issues;
}

function normalizeForLoopCheck(text: string): string {
  return normalizeText(text).replace(/\s+/g, " ").trim();
}

async function run() {
  const service = createChatService(null);
  const datasetPath = path.join(process.cwd(), "datasets", "eval_scenarios.jsonl");
  const scenarios = (await loadEvalScenarios(datasetPath)).filter((scenario) => scenario.category === "generator");

  const resultsPath = path.join(process.cwd(), "datasets", "generator_audit_runs.jsonl");
  const failuresPath = path.join(process.cwd(), "datasets", "generator_audit_failures.jsonl");
  await fs.writeFile(resultsPath, "", "utf-8");
  await fs.writeFile(failuresPath, "", "utf-8");

  let passed = 0;
  let failed = 0;

  for (const scenario of scenarios) {
    const session = createSessionData();
    const issues: string[] = [];
    const steps: GeneratorAuditStep[] = [];
    let previousReply = "";
    let previousMessage = "";

    for (let index = 0; index < scenario.messages.length; index += 1) {
      const message = scenario.messages[index]!;
      const result = await service.handleMessage({ message, session });
      const reply = result.reply;
      const normalizedReply = normalizeForLoopCheck(reply);
      const normalizedMessage = normalizeForLoopCheck(message);
      const criteria = session.categories.generator?.criteria;
      const missingFacts = [...session.structured.missingFacts];
      const stepIssues: string[] = [];
      const isGreetingOnlyTurn = index === 0 && result.intent === "greeting" && isPureGreetingMessage(message);
      const hasShortlistContext = Boolean(
        session.categories.generator?.lastRecommendedIds.length || session.categories.generator?.currentShortlist.length,
      );

      const step: GeneratorAuditStep = {
        turn: index + 1,
        message,
        reply,
        intent: result.intent,
        stage: session.structured.stage,
        domain: session.structured.domain,
        nextBestAction: session.structured.nextBestAction,
        missingFacts,
        productsCount: result.products?.length || 0,
      };
      steps.push(step);

      if (!isGreetingOnlyTurn && result.category !== "generator") {
        stepIssues.push(`turn ${step.turn}: category drifted to ${result.category}`);
      }

      if (!isGreetingOnlyTurn && session.structured.domain !== "generators") {
        stepIssues.push(`turn ${step.turn}: domain drifted to ${session.structured.domain}`);
      }

      if (!reply.trim()) {
        stepIssues.push(`turn ${step.turn}: empty reply`);
      }

      if (looksLikeOfftopicFallback(reply)) {
        stepIssues.push(`turn ${step.turn}: off-topic fallback reply inside generator scenario`);
      }

      if (
        previousReply &&
        normalizedReply === previousReply &&
        normalizedMessage !== previousMessage &&
        normalizedMessage.length > 2 &&
        !isLowInformationUserReply(message)
      ) {
        stepIssues.push(`turn ${step.turn}: repeated same reply despite new user input`);
      }

      if (result.intent === "contact_request" && !hasShortlistContext) {
        stepIssues.push(`turn ${step.turn}: contact request triggered before any concrete shortlist existed`);
      }

      if (step.stage === "closing_next_step" && !hasShortlistContext) {
        stepIssues.push(`turn ${step.turn}: closing step reached before any concrete shortlist existed`);
      }

      if (session.structured.nextBestAction === "ask_followup_questions" && !hasQuestion(reply)) {
        stepIssues.push(`turn ${step.turn}: follow-up stage without actual follow-up question`);
      }

      if (
        session.structured.nextBestAction !== "move_to_deal_step" &&
        session.structured.nextBestAction !== "fallback_response" &&
        !hasNextStep(reply)
      ) {
        stepIssues.push(`turn ${step.turn}: reply has no clear next step`);
      }

      if (missingFacts.includes("voltage") && shouldAskVoltageNow(criteria) && !asksVoltageQuestion(reply)) {
        stepIssues.push(`turn ${step.turn}: voltage still missing but reply did not ask about 220/380`);
      }

      if (missingFacts.includes("simultaneous_load") && shouldAskSimultaneousNow(criteria) && !asksSimultaneousQuestion(reply)) {
        stepIssues.push(`turn ${step.turn}: simultaneous load still missing but reply did not ask about simultaneity`);
      }

      if (missingFacts.includes("pump_details") && shouldAskPumpDetailsNow(criteria) && !asksPumpDetailsQuestion(reply)) {
        stepIssues.push(`turn ${step.turn}: pump details still missing but reply did not ask about pump specifics`);
      }

      if (criteria?.voltageConfirmed === true && asksVoltageQuestion(reply)) {
        stepIssues.push(`turn ${step.turn}: asked about voltage again after it was already confirmed`);
      }

      if (criteria?.simultaneousLoadConfirmed === true && asksSimultaneousQuestion(reply)) {
        stepIssues.push(`turn ${step.turn}: asked about simultaneous load again after it was already confirmed`);
      }

      if (criteria?.pumpDetailsConfirmed === true && asksPumpDetailsQuestion(reply)) {
        stepIssues.push(`turn ${step.turn}: asked about pump details again after they were already confirmed`);
      }

      if (step.stage === "recommendation" && result.products?.length && !looksLikeRecommendation(reply)) {
        stepIssues.push(`turn ${step.turn}: products were shown but reply does not look like recommendation text`);
      }

      if (
        shouldExpectShownProducts(message) &&
        step.stage === "recommendation" &&
        (result.intent === "product_search" || result.intent === "refine_search") &&
        (result.products?.length || 0) === 0
      ) {
        stepIssues.push(`turn ${step.turn}: user asked to see options but no product cards were returned`);
      }

      if (
        step.stage === "recommendation" &&
        missingFacts.some((fact) => ["voltage", "simultaneous_load", "pump_details"].includes(fact)) &&
        !isCatalogBrowseRequest(message)
      ) {
        stepIssues.push(`turn ${step.turn}: recommendation reached before mandatory generator facts were closed`);
      }

      stepIssues.push(...validateStressAnswer(message, reply).map((issue) => `turn ${step.turn}: ${issue}`));
      issues.push(...stepIssues);

      previousReply = normalizedReply;
      previousMessage = normalizedMessage;
    }

    const auditResult: GeneratorAuditResult = {
      scenarioId: scenario.id,
      title: scenario.title,
      success: issues.length === 0,
      issues,
      steps,
    };

    await fs.appendFile(resultsPath, `${JSON.stringify(auditResult)}\n`, "utf-8");

    if (issues.length === 0) {
      passed += 1;
    } else {
      failed += 1;
      await fs.appendFile(failuresPath, `${JSON.stringify(auditResult)}\n`, "utf-8");
    }
  }

  console.log(`Generator audit done. Scenarios: ${scenarios.length}, passed: ${passed}, failed: ${failed}`);
  console.log(`Runs: ${resultsPath}`);
  console.log(`Failures: ${failuresPath}`);
}

run().catch((error) => {
  console.error("Generator audit failed:", error);
  process.exit(1);
});
