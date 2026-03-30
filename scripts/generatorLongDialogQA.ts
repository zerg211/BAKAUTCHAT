import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { createChatService, createSessionData } from "../src/chat/service.js";
import {
  buildManualTranscriptAuditArtifacts,
  type ManualAuditTurnResult,
  type ManualChatLogTurn,
} from "../src/chat/manualTranscriptAudit.js";
import { includesAny, normalizeText } from "../src/chat/text.js";

type LongDialogScenario = {
  id: string;
  title: string;
  idleAfterTurns?: number[];
  expected?: {
    domain?: string;
    intent?: string;
    stage?: string;
  };
  messages: string[];
};

type IdleCheckResult = {
  afterTurn: number;
  reply: string | null;
  repeatedSuppressed: boolean;
  contextual: boolean;
};

type DialogRubric20 = {
  understanding20: number;
  logic20: number;
  context20: number;
  objectionHandling20: number;
  technicalTrust20: number;
  presentation20: number;
  closing20: number;
  idleFollowUp20: number;
  overall20: number;
};

type DialogRunResult = {
  id: string;
  title: string;
  messageCount: number;
  status: string;
  averageScore100: number;
  rubric20: DialogRubric20;
  finalIntent: string;
  finalStage: string;
  finalDomain: string;
  issueCodes: string[];
  highSeverityIssues: number;
  mediumSeverityIssues: number;
  idleChecks: IdleCheckResult[];
};

type DialogSummary = {
  generatedAt: string;
  scenarios: number;
  passed: number;
  warnings: number;
  failed: number;
  averageScore100: number;
  averageOverall20: number;
  averageUnderstanding20: number;
  averageLogic20: number;
  averageContext20: number;
  averageObjectionHandling20: number;
  averageTechnicalTrust20: number;
  averagePresentation20: number;
  averageClosing20: number;
  averageIdleFollowUp20: number;
  topIssueCodes: Array<{ code: string; count: number }>;
};

function average(values: number[]): number {
  if (!values.length) {
    return 0;
  }

  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function clamp20(value: number): number {
  return Math.max(0, Math.min(20, Math.round(value)));
}

function scoreFrom100(value: number): number {
  return clamp20(value / 5);
}

function collectIssueCounts(turns: ManualAuditTurnResult[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const turn of turns) {
    for (const issue of turn.issues) {
      counts.set(issue.code, (counts.get(issue.code) || 0) + 1);
    }
  }

  return counts;
}

function scoreContext20(turns: ManualAuditTurnResult[], issueCounts: Map<string, number>): number {
  let score = 20;

  score -= (issueCounts.get("repeated_reply") || 0) * 6;
  score -= (issueCounts.get("selected_model_ignored") || 0) * 6;
  score -= (issueCounts.get("repeated_recommendation_block") || 0) * 5;
  score -= (issueCounts.get("stage_fallback_on_topic") || 0) * 5;
  score -= (issueCounts.get("thanks_with_products") || 0) * 6;
  score -= (issueCounts.get("premature_generator_recommendation_without_discovery") || 0) * 6;

  if (!turns.some((turn) => turn.stage === "recommendation")) {
    score -= 3;
  }

  return clamp20(score);
}

function scoreTrust20(turns: ManualAuditTurnResult[], issueCounts: Map<string, number>): number {
  let score = 20;

  score -= (issueCounts.get("fact_question_not_answered") || 0) * 5;
  score -= (issueCounts.get("premature_stop_after_fact_lookup") || 0) * 4;
  score -= (issueCounts.get("tentative_simultaneous_treated_as_confirmed") || 0) * 4;

  for (const turn of turns) {
    const normalized = normalizeText(turn.assistantReply);
    if (
      normalized.includes("100 sovmestim") ||
      normalized.includes("lyuboy s avr podoydet") ||
      normalized.includes("tolko invertornyy podoydet")
    ) {
      score -= 6;
    }
  }

  return clamp20(score);
}

function scoreIdle20(idleChecks: IdleCheckResult[]): number {
  if (!idleChecks.length) {
    return 20;
  }

  let score = 20;

  for (const check of idleChecks) {
    if (!check.reply) {
      score -= 10;
      continue;
    }

    if (!check.repeatedSuppressed) {
      score -= 6;
    }

    if (!check.contextual) {
      score -= 4;
    }
  }

  return clamp20(score);
}

function computeRubric20(turns: ManualAuditTurnResult[], idleChecks: IdleCheckResult[]): DialogRubric20 {
  const issueCounts = collectIssueCounts(turns);
  const objectionTurns = turns.filter(
    (turn) => turn.stage === "objection_handling" || turn.intent === "consultation" || turn.intent === "comparison",
  );
  const recommendationTurns = turns.filter((turn) => turn.stage === "recommendation");
  const closingTurns = turns.filter((turn) => turn.stage === "closing_next_step");

  const understanding20 = scoreFrom100(
    average(turns.map((turn) => average([turn.questionScore, turn.answerScore, turn.logicScore]))),
  );
  const logic20 = scoreFrom100(average(turns.map((turn) => turn.logicScore)));
  const context20 = scoreContext20(turns, issueCounts);
  const objectionHandling20 = scoreFrom100(
    average(
      (objectionTurns.length ? objectionTurns : turns).map((turn) =>
        average([turn.answerScore, turn.logicScore, turn.followUpScore]),
      ),
    ),
  );
  const technicalTrust20 = scoreTrust20(turns, issueCounts);
  const presentation20 = scoreFrom100(
    average(
      (recommendationTurns.length ? recommendationTurns : turns).map((turn) =>
        average([turn.answerScore, turn.followUpScore, turn.imageScore]),
      ),
    ),
  );
  const closing20 = scoreFrom100(average((closingTurns.length ? closingTurns : turns).map((turn) => turn.closingScore)));
  const idleFollowUp20 = scoreIdle20(idleChecks);
  const overall20 = clamp20(
    average([
      understanding20,
      logic20,
      context20,
      objectionHandling20,
      technicalTrust20,
      presentation20,
      closing20,
      idleFollowUp20,
    ]),
  );

  return {
    understanding20,
    logic20,
    context20,
    objectionHandling20,
    technicalTrust20,
    presentation20,
    closing20,
    idleFollowUp20,
    overall20,
  };
}

function isContextualIdleReply(reply: string | null): boolean {
  if (!reply) {
    return false;
  }

  const normalized = normalizeText(reply);
  return includesAny(normalized, [
    "kakaya model",
    "kakaya iz",
    "zapasa",
    "bez lishney pereplaty",
    "imya i nomer telefona",
    "napishite prosto da",
    "vse verno",
    "vse podhodit",
    "kakaya model ponravilas",
    "nuzhen li vam zapas",
  ]);
}

async function loadScenarios(): Promise<LongDialogScenario[]> {
  const pathname = path.join(process.cwd(), "datasets", "generator_long_dialog_scenarios.json");
  const raw = await fs.readFile(pathname, "utf-8");
  const data = JSON.parse(raw) as LongDialogScenario[];

  assert.ok(Array.isArray(data) && data.length >= 2, "generator long dialog scenarios must contain at least two scenarios");
  for (const scenario of data) {
    assert.ok(scenario.messages.length >= 50, `${scenario.id}: each long dialog must contain at least 50 user messages`);
  }

  return data;
}

async function runScenario(scenario: LongDialogScenario): Promise<DialogRunResult> {
  const service = createChatService(null);
  const session = createSessionData();
  const logTurns: ManualChatLogTurn[] = [];
  const idleChecks: IdleCheckResult[] = [];
  const createdAtBase = Date.now();

  for (const [index, message] of scenario.messages.entries()) {
    const result = await service.handleMessage({ message, session });
    logTurns.push({
      createdAt: new Date(createdAtBase + index * 1000).toISOString(),
      sessionId: scenario.id,
      turn: index + 1,
      userMessage: message,
      assistantReply: result.reply,
      category: result.category,
      intent: result.intent,
      stage: session.structured.stage,
      nextBestAction: session.structured.nextBestAction,
      stickyCategory: session.stickyCategory,
      structured: session.structured,
      products: result.products || [],
      images: result.images || [],
    });

    if (scenario.idleAfterTurns?.includes(index + 1)) {
      const followUp = await service.handleIdleFollowUp({ session });
      const repeated = await service.handleIdleFollowUp({ session });
      idleChecks.push({
        afterTurn: index + 1,
        reply: followUp?.reply || null,
        repeatedSuppressed: repeated === null,
        contextual: isContextualIdleReply(followUp?.reply || null),
      });
    }
  }

  const audit = buildManualTranscriptAuditArtifacts(logTurns).sessionResults[0];
  assert.ok(audit, `${scenario.id}: audit result must exist`);

  if (scenario.expected?.domain) {
    assert.equal(audit.finalDomain, scenario.expected.domain, `${scenario.id}: final domain mismatch`);
  }
  if (scenario.expected?.intent) {
    assert.equal(audit.finalIntent, scenario.expected.intent, `${scenario.id}: final intent mismatch`);
  }
  if (scenario.expected?.stage) {
    assert.equal(audit.finalStage, scenario.expected.stage, `${scenario.id}: final stage mismatch`);
  }

  const rubric20 = computeRubric20(audit.turns, idleChecks);
  assert.equal(audit.status, "passed", `${scenario.id}: long dialog audit must pass without issues`);
  assert.equal(audit.highSeverityIssueCount, 0, `${scenario.id}: long dialog must not have high severity issues`);
  assert.ok(rubric20.overall20 >= 16, `${scenario.id}: overall20 is too low (${rubric20.overall20})`);
  assert.ok(rubric20.context20 >= 16, `${scenario.id}: context20 is too low (${rubric20.context20})`);
  assert.ok(rubric20.closing20 >= 16, `${scenario.id}: closing20 is too low (${rubric20.closing20})`);
  assert.ok(rubric20.idleFollowUp20 >= 18, `${scenario.id}: idleFollowUp20 is too low (${rubric20.idleFollowUp20})`);

  const issueCodes = [...collectIssueCounts(audit.turns).keys()];

  return {
    id: scenario.id,
    title: scenario.title,
    messageCount: scenario.messages.length,
    status: audit.status,
    averageScore100: audit.averageScore,
    rubric20,
    finalIntent: audit.finalIntent,
    finalStage: audit.finalStage,
    finalDomain: audit.finalDomain,
    issueCodes,
    highSeverityIssues: audit.highSeverityIssueCount,
    mediumSeverityIssues: audit.mediumSeverityIssueCount,
    idleChecks,
  };
}

function buildSummary(results: DialogRunResult[]): DialogSummary {
  const issueCounts = new Map<string, number>();

  for (const result of results) {
    for (const issueCode of result.issueCodes) {
      issueCounts.set(issueCode, (issueCounts.get(issueCode) || 0) + 1);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    scenarios: results.length,
    passed: results.filter((result) => result.status === "passed").length,
    warnings: results.filter((result) => result.status === "warning").length,
    failed: results.filter((result) => result.status === "failed").length,
    averageScore100: average(results.map((result) => result.averageScore100)),
    averageOverall20: average(results.map((result) => result.rubric20.overall20)),
    averageUnderstanding20: average(results.map((result) => result.rubric20.understanding20)),
    averageLogic20: average(results.map((result) => result.rubric20.logic20)),
    averageContext20: average(results.map((result) => result.rubric20.context20)),
    averageObjectionHandling20: average(results.map((result) => result.rubric20.objectionHandling20)),
    averageTechnicalTrust20: average(results.map((result) => result.rubric20.technicalTrust20)),
    averagePresentation20: average(results.map((result) => result.rubric20.presentation20)),
    averageClosing20: average(results.map((result) => result.rubric20.closing20)),
    averageIdleFollowUp20: average(results.map((result) => result.rubric20.idleFollowUp20)),
    topIssueCodes: [...issueCounts.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 10)
      .map(([code, count]) => ({ code, count })),
  };
}

async function main() {
  const scenarios = await loadScenarios();
  const results: DialogRunResult[] = [];

  for (const scenario of scenarios) {
    results.push(await runScenario(scenario));
  }

  const outputDir = path.join(process.cwd(), "datasets");
  await fs.mkdir(outputDir, { recursive: true });

  const runsPath = path.join(outputDir, "generator_long_dialog_runs.jsonl");
  const summaryPath = path.join(outputDir, "generator_long_dialog_summary.json");
  await fs.writeFile(runsPath, `${results.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf-8");

  const summary = buildSummary(results);
  await fs.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf-8");

  console.log(
    `Generator long dialog QA done. Scenarios: ${summary.scenarios}, passed: ${summary.passed}, warnings: ${summary.warnings}, failed: ${summary.failed}`,
  );
  console.log(
    `20-point rubric averages: overall=${summary.averageOverall20}, understanding=${summary.averageUnderstanding20}, logic=${summary.averageLogic20}, context=${summary.averageContext20}, objections=${summary.averageObjectionHandling20}, trust=${summary.averageTechnicalTrust20}, presentation=${summary.averagePresentation20}, closing=${summary.averageClosing20}, idle=${summary.averageIdleFollowUp20}`,
  );
  console.log(`Runs: ${runsPath}`);
  console.log(`Summary: ${summaryPath}`);
}

main().catch((error) => {
  console.error("Generator long dialog QA failed:", error);
  process.exit(1);
});
