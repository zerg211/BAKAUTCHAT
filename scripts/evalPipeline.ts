import fs from "node:fs/promises";
import path from "node:path";
import { createChatService, createSessionData } from "../src/chat/service.js";
import { normalizeText } from "../src/chat/text.js";
import type { ChatCategory } from "../src/chat/types.js";
import { loadEvalScenarios } from "./evalScenarioUtils.js";

type EvalRunStep = {
  turn: number;
  message: string;
  reply: string;
  category: string;
  intent: string;
  stage: string;
  candidatePoolSize: number;
  shortlistIds: string[];
};

type EvalRunResult = {
  scenarioId: string;
  title: string;
  scenarioCategory: string;
  success: boolean;
  errors: string[];
  steps: EvalRunStep[];
  candidatePoolSizes: number[];
  finalCategory: string;
  finalStage: string;
  finalIntent: string;
  finalDomain: string;
};

function asksForMoreOptions(message: string): boolean {
  const normalized = normalizeText(message);
  const hasExpandCue =
    normalized.includes("eshche") ||
    normalized.includes("bolshe") ||
    normalized.includes("ves spisok") ||
    normalized.includes("ves podhodyashchiy spisok") ||
    normalized.includes("ves relevantnyy pul");
  const hasListCue =
    normalized.includes("variant") ||
    normalized.includes("spisok") ||
    normalized.includes("pul");

  return hasExpandCue && hasListCue;
}

function expectedFinalCategoryForScenario(category: string): string | null {
  switch (category) {
    case "generator":
      return "generator";
    case "plate":
      return "plate";
    case "diamond":
      return "diamond";
    case "spare_parts":
      return "spare_parts";
    default:
      return null;
  }
}

function expectedFinalDomainForScenario(category: string): string | null {
  switch (category) {
    case "generator":
      return "generators";
    case "plate":
      return "compaction_equipment";
    case "diamond":
      return "cutting_equipment";
    case "spare_parts":
      return "spare_parts";
    default:
      return null;
  }
}

async function run() {
  const service = createChatService(null);
  const datasetPath = path.join(process.cwd(), "datasets", "eval_scenarios.jsonl");
  const scenarios = await loadEvalScenarios(datasetPath);

  const outputDir = path.join(process.cwd(), "datasets");
  await fs.mkdir(outputDir, { recursive: true });

  const runResultsPath = path.join(outputDir, "graded_runs.jsonl");
  const failuresPath = path.join(outputDir, "chat_failures.jsonl");
  const trainingPath = path.join(outputDir, "training_candidates.jsonl");

  await fs.writeFile(runResultsPath, "", "utf-8");
  await fs.writeFile(failuresPath, "", "utf-8");
  await fs.writeFile(trainingPath, "", "utf-8");

  let passed = 0;
  let failed = 0;

  for (const scenario of scenarios) {
    const session = createSessionData();
    const steps: EvalRunStep[] = [];
    const errors: string[] = [];

    for (let i = 0; i < scenario.messages.length; ++i) {
      const message = scenario.messages[i];
      const response = await service.handleMessage({ message, session });

      const categoryState = session.categories[response.category];
      const candidatePoolSize = categoryState?.candidatePool.length || 0;
      const shortlistIds = categoryState?.currentShortlist.map((candidate) => candidate.item.id) || [];

      const step: EvalRunStep = {
        turn: i + 1,
        message,
        reply: response.reply,
        category: response.category,
        intent: response.intent,
        stage: session.structured.stage,
        candidatePoolSize,
        shortlistIds,
      };

      steps.push(step);

      if (i === scenario.messages.length - 1 && scenario.expected) {
        if (scenario.expected.stage && scenario.expected.stage !== session.structured.stage) {
          errors.push(`expected stage ${scenario.expected.stage} got ${session.structured.stage}`);
        }
        if (scenario.expected.intent && scenario.expected.intent !== response.intent) {
          errors.push(`expected intent ${scenario.expected.intent} got ${response.intent}`);
        }
        if (scenario.expected.domain && scenario.expected.domain !== session.structured.domain) {
          errors.push(`expected domain ${scenario.expected.domain} got ${session.structured.domain}`);
        }
      }

      const shouldExposeProductCards =
        step.category === "generator" &&
        session.structured.stage === "recommendation" &&
        (response.intent === "product_search" || response.intent === "refine_search");

      if (shouldExposeProductCards && !response.products?.length) {
        errors.push("recommendation stage without products");
      }

      if (asksForMoreOptions(message) && session.structured.stage === "discovery") {
        errors.push("more options follow-up stayed in discovery stage");
      }
    }

    const finalCategory = steps.at(-1)?.category || "";
    const finalStage = steps.at(-1)?.stage || "";
    const expectedFinalCategory = expectedFinalCategoryForScenario(scenario.category);
    const expectedFinalDomain = expectedFinalDomainForScenario(scenario.category);

    if (expectedFinalCategory && finalCategory !== expectedFinalCategory) {
      errors.push(`scenario category ${scenario.category} ended as ${finalCategory}`);
    }

    if (expectedFinalDomain && session.structured.domain !== expectedFinalDomain) {
      errors.push(`scenario category ${scenario.category} ended in domain ${session.structured.domain}`);
    }

    if (expectedFinalCategory && finalStage === "fallback") {
      errors.push(`scenario category ${scenario.category} fell back instead of staying on-domain`);
    }

    const success = errors.length === 0;
    if (success) passed += 1;
    else failed += 1;

    const runResult: EvalRunResult = {
      scenarioId: scenario.id,
      title: scenario.title,
      scenarioCategory: scenario.category,
      success,
      errors,
      steps,
      candidatePoolSizes: steps.map((step) => step.candidatePoolSize),
      finalCategory: steps.at(-1)?.category || "",
      finalStage: steps.at(-1)?.stage || "",
      finalIntent: steps.at(-1)?.intent || "",
      finalDomain: session.structured.domain,
    };

    await fs.appendFile(runResultsPath, `${JSON.stringify(runResult)}\n`, "utf-8");

    if (!success) {
      await fs.appendFile(failuresPath, `${JSON.stringify(runResult)}\n`, "utf-8");
    }

    const trainingFinalCategory = (steps.at(-1)?.category || "general") as ChatCategory;
    const finalProducts =
      (session.categories[trainingFinalCategory]?.currentShortlist || []).map((candidate) => candidate.item.id) || [];

    const trainingExample = {
      scenarioId: scenario.id,
      scenarioCategory: scenario.category,
      session: {
        history: session.history,
        structured: session.structured,
        categories: Object.fromEntries(
          Object.entries(session.categories).map(([key, value]) => [
            key,
            {
              candidatePool: value?.candidatePool?.map((candidate) => candidate.item.id) || [],
              currentShortlist: value?.currentShortlist?.map((candidate) => candidate.item.id) || [],
            },
          ]),
        ),
      },
      finalProducts,
    };

    await fs.appendFile(trainingPath, `${JSON.stringify(trainingExample)}\n`, "utf-8");
  }

  console.log(`Eval pipeline done. Scenarios: ${scenarios.length}, passed: ${passed}, failed: ${failed}`);
  console.log(`Run results: ${runResultsPath}`);
  console.log(`Failures: ${failuresPath}`);
  console.log(`Training candidates: ${trainingPath}`);
}

run().catch((error) => {
  console.error("Eval pipeline failed:", error);
  process.exit(1);
});
