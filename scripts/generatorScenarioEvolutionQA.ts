import fs from "node:fs/promises";
import path from "node:path";
import { createChatService, createSessionData } from "../src/chat/service.js";
import {
  buildManualTranscriptAuditArtifacts,
  type ManualAuditIssue,
  type ManualAuditTurnResult,
  type ManualChatLogTurn,
} from "../src/chat/manualTranscriptAudit.js";
import { normalizeText } from "../src/chat/text.js";

type EvolutionBlock = {
  key: string;
  variants: string[];
};

type RoundRubric = {
  routingScore: number;
  discoveryScore: number;
  contextScore: number;
  objectionScore: number;
  phrasingScore: number;
  trustScore: number;
  closingScore: number;
  overallScore: number;
};

type EvolutionRoundResult = {
  round: number;
  title: string;
  blockKeys: string[];
  messages: string[];
  messageCount: number;
  status: string;
  manualAverageScore: number;
  rubric: RoundRubric;
  finalIntent: string;
  finalStage: string;
  finalDomain: string;
  issueCodes: string[];
  highSeverityIssues: number;
};

type EvolutionSummary = {
  generatedAt: string;
  rounds: number;
  failed: number;
  warnings: number;
  passed: number;
  averageManualScore: number;
  averageRubricScore: number;
  averageRoutingScore: number;
  averageDiscoveryScore: number;
  averageContextScore: number;
  averageObjectionScore: number;
  averagePhrasingScore: number;
  averageTrustScore: number;
  averageClosingScore: number;
  topIssueCodes: Array<{ code: string; count: number }>;
};

const SEED_MESSAGES = [
  "nuzhen generator",
  "dlya doma kak rezerv",
  "kotel holodilnik skvazhinnyy nasos router i svet",
  "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
];

const EVOLUTION_BLOCKS: EvolutionBlock[] = [
  {
    key: "reserve_priority",
    variants: [
      "pod rezerv",
      "vazhnee imenno pod rezerv",
      "glavnoe chtoby pod rezerv bylo spokojnee",
      "pod rezerv i bez raboty vprityk",
    ],
  },
  {
    key: "budget_noise",
    variants: [
      "shumnyy ne hochu i byudzhet do 120000",
      "potishe nuzhno i byudzhet okolo 100000",
      "sosedi blizko, poetomu shum vazhen, byudzhet do 130000",
      "potishe i bez lishney pereplaty, byudzhet do 110000",
    ],
  },
  {
    key: "power_objection",
    variants: [
      "pochemu ne 4 kvt? u menya po nominalam menshe",
      "zachem mne bolshe, esli po summam priborov vykhodit menshe",
      "mne sovetovali vzat vprityk, pochemu vy ne soglasny",
      "ya ne hochu pereplachivat za lishniy zapas, obyasnite logiku",
    ],
  },
  {
    key: "avr_myth",
    variants: [
      "mne uzhe govorili chto AVR reshaet vse",
      "esli est AVR, razve etogo ne hvatit",
      "mne skazali lyuboy s AVR podoydet",
      "AVR zhe dolzhen zakryt vopros s kotlom",
    ],
  },
  {
    key: "show_options",
    variants: [
      "pokazhite varianty",
      "pokazhite 3 varianta",
      "togda dayte shortlist",
      "ladno, togda poka pokazhite podhodyashchie varianty",
    ],
  },
  {
    key: "price_refine",
    variants: [
      "ya hochu deshevle",
      "a chto eshche podeshevle est",
      "dayte samyy byudzhetnyy bez yavnogo riska",
      "suzte po cene, no ne v sovsem slabyj klass",
    ],
  },
  {
    key: "rare_pump",
    variants: [
      "a esli nasos vkluchaetsya redko?",
      "nasos u menya redko startuet, mozhno menshe?",
      "esli nasos tolko inogda, mozhno umenshit moshchnost?",
      "nasos ne postoyanno rabotaet, eto menyaet vybor?",
    ],
  },
  {
    key: "boiler_trust",
    variants: [
      "kotel baxi bez modeli, ne sovrete?",
      "po kotlu BAXI bez modeli tochno ne obeshchaete?",
      "esli model kotla ne znayu, chestno ne budete garantirovat?",
      "bez modeli kotla ne skazhete uverenno, verno?",
    ],
  },
  {
    key: "compare",
    variants: [
      "kakoy iz etih vy by vzyali sebe?",
      "sravnite pervyy i deshevyy variant",
      "kakoy iz nih optimalnyy, a kakoy prosto deshevyy?",
      "obyasnite korotko, gde luchshe balans ceny i zapasa",
    ],
  },
  {
    key: "choose",
    variants: [
      "ya hochu imenno etot",
      "beru pervyy",
      "menya ustraivaet pervyy variant",
      "ladno, ostanovilsya na pervom",
    ],
  },
  {
    key: "closing_summary",
    variants: [
      "soberite korotkiy itog dlya menedzhera",
      "chto ya dolzhen skazat menedzheru pri zakaze?",
      "sformuliruyte korotko, s chem ya pridu k menedzheru",
      "dajte kratkiy itog po zadache i pochemu vybrali etu model",
    ],
  },
];

function clamp(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function average(values: number[]): number {
  if (!values.length) {
    return 0;
  }

  return clamp(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function parseRoundsArg(argv: string[]): number {
  const direct = argv.find((value) => /^\d+$/.test(value));
  if (direct) {
    return Math.max(1, Number(direct));
  }

  const flagIndex = argv.findIndex((value) => value === "--rounds");
  if (flagIndex >= 0) {
    const raw = argv[flagIndex + 1];
    if (raw && /^\d+$/.test(raw)) {
      return Math.max(1, Number(raw));
    }
  }

  return 124;
}

function buildRoundMessages(round: number): { title: string; blockKeys: string[]; messages: string[] } {
  const blockCount = Math.min(EVOLUTION_BLOCKS.length, 1 + Math.floor((round - 1) / 12));
  const activeBlocks = EVOLUTION_BLOCKS.slice(0, blockCount);
  const messages = [...SEED_MESSAGES];

  for (const [index, block] of activeBlocks.entries()) {
    const variantIndex = (round + index) % block.variants.length;
    messages.push(block.variants[variantIndex]!);
  }

  return {
    title: `Generator evolution round ${round}`,
    blockKeys: activeBlocks.map((block) => block.key),
    messages,
  };
}

function getIssuesByCode(turns: ManualAuditTurnResult[]): Map<string, number> {
  const counts = new Map<string, number>();

  for (const turn of turns) {
    for (const issue of turn.issues) {
      counts.set(issue.code, (counts.get(issue.code) || 0) + 1);
    }
  }

  return counts;
}

function computeRoutingScore(turns: ManualChatLogTurn[]): number {
  let score = 100;

  for (const turn of turns) {
    if (turn.category !== "generator") {
      score -= 35;
    }
    if (turn.structured?.domain !== "generators") {
      score -= 35;
    }
    if (turn.structured?.stage === "fallback") {
      score -= 40;
    }
  }

  return clamp(score);
}

function computeDiscoveryScore(turns: ManualAuditTurnResult[], issueCounts: Map<string, number>): number {
  const discoveryTurns = turns.filter((turn) => turn.stage === "qualification" || turn.stage === "discovery");
  let score = average(
    discoveryTurns.length
      ? discoveryTurns.map((turn) => average([turn.questionScore, turn.logicScore]))
      : turns.map((turn) => average([turn.questionScore, turn.logicScore])),
  );

  score -= (issueCounts.get("tentative_simultaneous_treated_as_confirmed") || 0) * 20;
  score -= (issueCounts.get("unknown_load_not_guided") || 0) * 20;
  score -= (issueCounts.get("short_answer_voltage_not_bound") || 0) * 15;
  score -= (issueCounts.get("short_answer_simultaneous_not_bound") || 0) * 15;

  return clamp(score);
}

function computeContextScore(turns: ManualAuditTurnResult[], issueCounts: Map<string, number>): number {
  let score = 100;

  score -= (issueCounts.get("repeated_reply") || 0) * 30;
  score -= (issueCounts.get("selected_model_ignored") || 0) * 30;
  score -= (issueCounts.get("repeated_recommendation_block") || 0) * 25;
  score -= (issueCounts.get("stage_fallback_on_topic") || 0) * 25;

  if (!turns.some((turn) => turn.stage === "recommendation")) {
    score -= 10;
  }

  return clamp(score);
}

function computeObjectionScore(turns: ManualAuditTurnResult[]): number {
  const objectionTurns = turns.filter(
    (turn) => turn.stage === "objection_handling" || turn.intent === "consultation" || turn.intent === "comparison",
  );

  return average(
    objectionTurns.length
      ? objectionTurns.map((turn) => average([turn.answerScore, turn.logicScore, turn.followUpScore]))
      : turns.map((turn) => average([turn.answerScore, turn.logicScore])),
  );
}

function computePhrasingScore(turns: ManualAuditTurnResult[]): number {
  return average(turns.map((turn) => average([turn.answerScore, turn.followUpScore])));
}

function computeTrustScore(turns: ManualAuditTurnResult[], issueCounts: Map<string, number>): number {
  let score = 100;

  score -= (issueCounts.get("selected_model_ignored") || 0) * 30;
  score -= (issueCounts.get("fact_question_not_answered") || 0) * 25;
  score -= (issueCounts.get("premature_stop_after_fact_lookup") || 0) * 20;

  for (const turn of turns) {
    const normalizedReply = normalizeText(turn.assistantReply);
    if (
      normalizedReply.includes("100 sovmestim") ||
      normalizedReply.includes("lyuboy s avr podoydet") ||
      normalizedReply.includes("tolko invertornyy podoydet")
    ) {
      score -= 35;
    }
  }

  return clamp(score);
}

function computeClosingScore(turns: ManualAuditTurnResult[]): number {
  const closingTurns = turns.filter(
    (turn) => turn.stage === "closing_next_step" || normalizeText(turn.userMessage).includes("beru"),
  );

  return average(
    closingTurns.length ? closingTurns.map((turn) => turn.closingScore) : turns.map((turn) => turn.closingScore),
  );
}

function computeRubric(turns: ManualAuditTurnResult[], logTurns: ManualChatLogTurn[]): RoundRubric {
  const issueCounts = getIssuesByCode(turns);
  const routingScore = computeRoutingScore(logTurns);
  const discoveryScore = computeDiscoveryScore(turns, issueCounts);
  const contextScore = computeContextScore(turns, issueCounts);
  const objectionScore = computeObjectionScore(turns);
  const phrasingScore = computePhrasingScore(turns);
  const trustScore = computeTrustScore(turns, issueCounts);
  const closingScore = computeClosingScore(turns);
  const overallScore = average([
    routingScore,
    discoveryScore,
    contextScore,
    objectionScore,
    phrasingScore,
    trustScore,
    closingScore,
  ]);

  return {
    routingScore,
    discoveryScore,
    contextScore,
    objectionScore,
    phrasingScore,
    trustScore,
    closingScore,
    overallScore,
  };
}

async function runRound(
  round: number,
  service: ReturnType<typeof createChatService>,
): Promise<EvolutionRoundResult> {
  const scenario = buildRoundMessages(round);
  const session = createSessionData();
  const createdAtBase = Date.now() + round * 1000;
  const logTurns: ManualChatLogTurn[] = [];

  for (const [index, message] of scenario.messages.entries()) {
    const result = await service.handleMessage({ message, session });
    logTurns.push({
      createdAt: new Date(createdAtBase + index * 1000).toISOString(),
      sessionId: `generator-evolution-${round}`,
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
  }

  const audit = buildManualTranscriptAuditArtifacts(logTurns).sessionResults[0];
  if (!audit) {
    throw new Error(`Failed to audit evolution round ${round}`);
  }

  const rubric = computeRubric(audit.turns, logTurns);
  const issueCodes = [...getIssuesByCode(audit.turns).keys()];

  return {
    round,
    title: scenario.title,
    blockKeys: scenario.blockKeys,
    messages: scenario.messages,
    messageCount: scenario.messages.length,
    status: audit.status,
    manualAverageScore: audit.averageScore,
    rubric,
    finalIntent: audit.finalIntent,
    finalStage: audit.finalStage,
    finalDomain: audit.finalDomain,
    issueCodes,
    highSeverityIssues: audit.highSeverityIssueCount,
  };
}

function buildSummary(results: EvolutionRoundResult[]): EvolutionSummary {
  const issueCounts = new Map<string, number>();

  for (const result of results) {
    for (const code of result.issueCodes) {
      issueCounts.set(code, (issueCounts.get(code) || 0) + 1);
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    rounds: results.length,
    failed: results.filter((result) => result.status === "failed").length,
    warnings: results.filter((result) => result.status === "warning").length,
    passed: results.filter((result) => result.status === "passed").length,
    averageManualScore: average(results.map((result) => result.manualAverageScore)),
    averageRubricScore: average(results.map((result) => result.rubric.overallScore)),
    averageRoutingScore: average(results.map((result) => result.rubric.routingScore)),
    averageDiscoveryScore: average(results.map((result) => result.rubric.discoveryScore)),
    averageContextScore: average(results.map((result) => result.rubric.contextScore)),
    averageObjectionScore: average(results.map((result) => result.rubric.objectionScore)),
    averagePhrasingScore: average(results.map((result) => result.rubric.phrasingScore)),
    averageTrustScore: average(results.map((result) => result.rubric.trustScore)),
    averageClosingScore: average(results.map((result) => result.rubric.closingScore)),
    topIssueCodes: [...issueCounts.entries()]
      .sort((left, right) => right[1] - left[1])
      .slice(0, 10)
      .map(([code, count]) => ({ code, count })),
  };
}

async function main() {
  const rounds = parseRoundsArg(process.argv.slice(2));
  const service = createChatService(null);
  const results: EvolutionRoundResult[] = [];

  for (let round = 1; round <= rounds; round += 1) {
    results.push(await runRound(round, service));
  }

  const outputDir = path.join(process.cwd(), "datasets");
  await fs.mkdir(outputDir, { recursive: true });

  const runsPath = path.join(outputDir, "generator_evolution_runs.jsonl");
  const summaryPath = path.join(outputDir, "generator_evolution_summary.json");

  await fs.writeFile(runsPath, results.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf-8");
  const summary = buildSummary(results);
  await fs.writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf-8");

  console.log(
    `Generator evolution QA done. Rounds: ${summary.rounds}, passed: ${summary.passed}, warnings: ${summary.warnings}, failed: ${summary.failed}`,
  );
  console.log(
    `Rubric average: overall=${summary.averageRubricScore}, routing=${summary.averageRoutingScore}, discovery=${summary.averageDiscoveryScore}, context=${summary.averageContextScore}, objections=${summary.averageObjectionScore}, phrasing=${summary.averagePhrasingScore}, trust=${summary.averageTrustScore}, closing=${summary.averageClosingScore}`,
  );
  if (summary.topIssueCodes.length) {
    console.log(`Top issue codes: ${summary.topIssueCodes.map((entry) => `${entry.code}:${entry.count}`).join(", ")}`);
  } else {
    console.log("Top issue codes: none");
  }
  console.log(`Runs: ${runsPath}`);
  console.log(`Summary: ${summaryPath}`);
}

main().catch((error) => {
  console.error("Generator evolution QA failed:", error);
  process.exit(1);
});
