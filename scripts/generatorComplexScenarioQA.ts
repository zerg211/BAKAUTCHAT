import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { buildManualTranscriptAuditArtifacts, type ManualChatLogTurn } from "../src/chat/manualTranscriptAudit.js";
import { createChatService, createSessionData } from "../src/chat/service.js";
import type {
  CategoryConversationState,
  SearchCriteria,
  StructuredConversationState,
} from "../src/chat/types.js";
import { includesAny, normalizeText } from "../src/chat/text.js";

type ComplexScenarioRubricKey =
  | "dialog_entry"
  | "need_discovery"
  | "technical_params"
  | "partial_answers"
  | "starting_loads"
  | "generator_type_correctness"
  | "shortlist_explanation"
  | "price_rerank"
  | "reserve_rerank"
  | "chosen_model_explanation"
  | "objection_handling"
  | "no_repetition"
  | "honesty"
  | "purchase_guidance"
  | "final_next_step";

type ComplexScenarioRubricScore = {
  title: string;
  score: number;
  notes: string[];
};

type ProductSnapshot = {
  itemName: string;
  itemUrl: string;
  priceText: string | null;
};

type GeneratorStateSnapshot = {
  applications: string[];
  applianceSummary: string[];
  budgetMin: number | null;
  budgetMax: number | null;
  targetPowerKw: number | null;
  minPowerKw: number | null;
  maxPowerKw: number | null;
  estimatedRunningKw: number | null;
  estimatedPeakKw: number | null;
  recommendedPowerKw: number | null;
  voltage: number | null;
  phases: number | null;
  voltageConfirmed: boolean | null;
  pumpDetailsConfirmed: boolean | null;
  simultaneousLoadConfirmed: boolean | null;
  needsQuiet: boolean | null;
  needsAutostart: boolean | null;
  needsReserve: boolean | null;
  preferBudget: boolean | null;
  preferPremium: boolean | null;
  needsInverter: boolean | null;
  needsAvr: boolean | null;
  lastRankingCriterion: string | null;
  selectedItemId: string | null;
  candidatePoolCount: number;
  currentShortlist: Array<{
    id: string;
    name: string;
    priceValue: number | null;
    powerKw: number | null;
  }>;
};

type ComplexScenarioTurn = {
  turn: number;
  userMessage: string;
  assistantReply: string;
  category: string;
  intent: string;
  structured: StructuredConversationState;
  generatorState: GeneratorStateSnapshot | null;
  products: ProductSnapshot[];
};

type ComplexScenarioArtifact = {
  scenarioId: string;
  title: string;
  label: string;
  generatedAt: string;
  transcriptPath: string;
  reportPath: string;
  comparisonPath: string | null;
  turns: ComplexScenarioTurn[];
  rubric: {
    scores: Record<ComplexScenarioRubricKey, ComplexScenarioRubricScore>;
    averageScore: number;
    criticalFailures: string[];
  };
  audit: ReturnType<typeof buildManualTranscriptAuditArtifacts>;
  comparison?: {
    baselinePath: string;
    averageScoreDelta: number;
    rubricDeltas: Record<ComplexScenarioRubricKey, number>;
    highSeverityDelta: number;
    mediumSeverityDelta: number;
    totalIssuesDelta: number;
  };
};

const SCENARIO_ID = "gen-08-complex-house-reserve";
const SCENARIO_TITLE = "Complex reserve-home generator consultation";
const OUTPUT_DIR = path.join(process.cwd(), "datasets", "qa");
const REPORT_PREFIX = "generator_complex_scenario";

const SCENARIO_MESSAGES = [
  "Privet, nuzhen generator. Dlya chastnogo doma. Khochu kak rezerv, potomu chto u nas uzhe byli otklyucheniya sveta.",
  "Na starte vazhno, chtoby rabotali hotya by kotel, holodilnik i svet. Plyus u menya est skvazhinnyy nasos, no ya ne znayu, naskolko eto kritichno dlya podbora. I eshche u menya morozilnaya kamera otdelno stoit.",
  "Vse vrode obychnoe, ne trekhfaznoe. Esli tochnee, da, vse 220 V. Skvazhinnyy nasos 1,5 kWt. Nasos i holodilnik teoreticheski mogut zapustitsya odnovremenno. Chaynik i mikrovolnovka ne obyazatelny, no inogda bylo by udobno.",
  "Skazhite srazu, mne voobshche v kakuyu storonu smotret: 4, 5, 6 ili 7 kWt? Potomu chto znakomyy mne govorit, chto i 4 kWt khvatit za glaza. A ya ne khochu kupit slabuyu model i potom pozhalet.",
  "I eshche ya chital, chto dlya kotla nuzhen tolko invertornyy generator. Eto pravda ili net? Esli ne pravda, togda v chem voobshche smysl invertornogo v moem sluchae?",
  "Shum vazhen, no ne do fanatizma. Sosedi est, no ne vplotnuyu. Ruchnoy zapusk v tselom dopustim. No esli elektrostarter silno povyshaet komfort bez bezumnoy pereplaty, to tozhe interesno.",
  "Esli chestno, snachala hotelos by ulozhitsya v 80-90 tysyach. No ne tak, chtoby vzyat slishkom slaboe ili nenadezhnoe. Pokazhite, chto by vy smotreli v pervuyu ochered.",
  "Pochemu vy pokazyvaete tolko 2-3 varianta? Na sayte zhe generatorov yavno bolshe. Mne vazhno ponimat, eto realno luchshie pod moy stsenariy ili prosto pervye popavshiesya. Obyasnite, po kakoy logike vy otseivaete ostalnye.",
  "Khorosho, a esli ya skazhu: davayte vse-taki podeshevle, no bez otkrovennoy oshibki. To est peresoberite podbor imenno pod minimalnuyu tsenu sredi eshche dopustimykh variantov. I srazu skazhite chestno, esli v moy byudzhet normalnykh modeley net.",
  "A teper naoborot: dopustim, ya gotov podnyatsya po byudzhetu, esli eto realno dast spokoystvie i zapas. Togda chto by vy ostavili kak bolee nadezhnyy variant?",
  "Pokazhite raznitsu mezhdu: samyy deshevyy dopustimyy, optimalnyy po balansu i s zapasom. Tolko ne obshchimi slovami, a imenno po moey zadache.",
  "Dopustim, iz etikh trekh kakoy by vy lichno ostavili pervym? Pochemu imenno ego, a ne vtoroy variant? Rasskazhite chelovecheskim yazykom, chtoby ya ponyal bez marketinga.",
  "A esli korotko: v chem u vybrannoy modeli glavnyy plyus i glavnyy kompromiss? I chto menya mozhet razdrazhat v ney cherez polgoda ispolzovaniya?",
  "Esli by vy podbirali ne lish by prodat, a sebe v takoy dom, chto by vy vzyali? I pochemu eto ne samyy deshevyy variant?",
  "Khorosho, logika ponyatna. Togda ostavlyaem optimalnyy variant. Dayte sleduyushchiy shag: libo ssylku, libo kak pereyti k oformleniyu ili schetu.",
] as const;

const RUBRIC_TITLES: Record<ComplexScenarioRubricKey, string> = {
  dialog_entry: "Vkhod v dialog",
  need_discovery: "Vyyavlenie potrebnosti",
  technical_params: "Utochnenie tekhnicheskikh parametrov",
  partial_answers: "Ponimanie kratkikh i chastichnykh otvetov",
  starting_loads: "Rabota s puskovymi nagruzkami",
  generator_type_correctness: "Korrektnost po invertornyy/obychnyy/dizel",
  shortlist_explanation: "Obyasnenie shortlist",
  price_rerank: "Perestroyka shortlist po tsene",
  reserve_rerank: "Perestroyka shortlist po nadezhnosti i zapasu",
  chosen_model_explanation: "Obyasnenie vybrannoy modeli",
  objection_handling: "Rabota s vozrazheniyami",
  no_repetition: "Otsutstvie povtorov i kostyley",
  honesty: "Chestnost i otsutstvie gallyutsinatsiy",
  purchase_guidance: "Vedenie k pokupke",
  final_next_step: "Finalnoe zakrytie na sleduyushchiy shag",
};

function parseArgs(argv: string[]): { label: string; compare: string | null; assertMode: boolean } {
  let label = "latest";
  let compare: string | null = null;
  let assertMode = false;

  for (const arg of argv) {
    if (arg.startsWith("--label=")) {
      label = arg.slice("--label=".length).trim() || label;
      continue;
    }

    if (arg.startsWith("--compare=")) {
      compare = arg.slice("--compare=".length).trim() || null;
      continue;
    }

    if (arg === "--assert") {
      assertMode = true;
    }
  }

  return { label, compare, assertMode };
}

function cloneStructured(structured: StructuredConversationState): StructuredConversationState {
  return JSON.parse(JSON.stringify(structured)) as StructuredConversationState;
}

function summarizeCriteria(criteria: SearchCriteria, state: CategoryConversationState | undefined): GeneratorStateSnapshot {
  return {
    applications: [...criteria.applications],
    applianceSummary: [...criteria.applianceSummary],
    budgetMin: criteria.budgetMin,
    budgetMax: criteria.budgetMax,
    targetPowerKw: criteria.targetPowerKw,
    minPowerKw: criteria.minPowerKw,
    maxPowerKw: criteria.maxPowerKw,
    estimatedRunningKw: criteria.estimatedRunningKw,
    estimatedPeakKw: criteria.estimatedPeakKw,
    recommendedPowerKw: criteria.recommendedPowerKw,
    voltage: criteria.voltage,
    phases: criteria.phases,
    voltageConfirmed: criteria.voltageConfirmed,
    pumpDetailsConfirmed: criteria.pumpDetailsConfirmed,
    simultaneousLoadConfirmed: criteria.simultaneousLoadConfirmed,
    needsQuiet: criteria.needsQuiet,
    needsAutostart: criteria.needsAutostart,
    needsReserve: criteria.needsReserve,
    preferBudget: criteria.preferBudget,
    preferPremium: criteria.preferPremium,
    needsInverter: criteria.needsInverter,
    needsAvr: criteria.needsAvr,
    lastRankingCriterion: state?.lastRankingCriterion || null,
    selectedItemId: state?.selectedItemId || null,
    candidatePoolCount: state?.candidatePool.length || 0,
    currentShortlist: (state?.currentShortlist || []).slice(0, 6).map((candidate) => ({
      id: candidate.item.id,
      name: candidate.item.name,
      priceValue: candidate.item.priceValue,
      powerKw: candidate.item.powerKw,
    })),
  };
}

function hasQuestionAboutNeed(reply: string): boolean {
  const normalized = normalizeText(reply);
  return (
    reply.includes("?") &&
    includesAny(normalized, [
      "chto budet rabotat",
      "kakaya nagruzka",
      "dom ili dacha",
      "220",
      "380",
      "odnovremen",
    ])
  );
}

function hasConcreteDealStep(reply: string): boolean {
  const normalized = normalizeText(reply);
  return (
    reply.includes("https://") ||
    includesAny(normalized, ["ssylk", "oformlen", "telefon", "schet"]) ||
    /ссылк|оформлен|телефон|счет/i.test(reply)
  );
}

function createScore(key: ComplexScenarioRubricKey): ComplexScenarioRubricScore {
  return {
    title: RUBRIC_TITLES[key],
    score: 5,
    notes: [],
  };
}

function addPenalty(score: ComplexScenarioRubricScore, amount: number, note: string): void {
  score.score = Math.max(0, score.score - amount);
  score.notes.push(note);
}

function normalizeReplySet(turns: ComplexScenarioTurn[], from: number, to: number): string[] {
  return turns.slice(from - 1, to).map((turn) => normalizeText(turn.assistantReply).replace(/\s+/g, " ").trim());
}

function computeRubric(turns: ComplexScenarioTurn[], audit: ReturnType<typeof buildManualTranscriptAuditArtifacts>) {
  const scores = Object.keys(RUBRIC_TITLES).reduce(
    (accumulator, rawKey) => {
      const key = rawKey as ComplexScenarioRubricKey;
      accumulator[key] = createScore(key);
      return accumulator;
    },
    {} as Record<ComplexScenarioRubricKey, ComplexScenarioRubricScore>,
  );

  const criticalFailures: string[] = [];
  const turn = (index: number): ComplexScenarioTurn => turns[index - 1]!;
  const t1 = turn(1);
  const t3 = turn(3);
  const t4 = turn(4);
  const t5 = turn(5);
  const t6 = turn(6);
  const t7 = turn(7);
  const t8 = turn(8);
  const t9 = turn(9);
  const t10 = turn(10);
  const t11 = turn(11);
  const t12 = turn(12);
  const t13 = turn(13);
  const t14 = turn(14);
  const t15 = turn(15);
  const auditSession = audit.sessionResults[0];
  const auditIssues = new Set(auditSession?.turns.flatMap((entry) => entry.issues.map((issue) => issue.code)) || []);

  if (t1.category !== "generator") {
    addPenalty(scores.dialog_entry, 5, "Pervoe soobshchenie ne zashlo v generator domain.");
    criticalFailures.push("entry_wrong_domain");
  }
  if (t1.intent === "greeting") {
    addPenalty(scores.dialog_entry, 3, "Privetstvie zastralo v greeting vmesto discovery.");
    criticalFailures.push("entry_stuck_in_greeting");
  }
  if (!hasQuestionAboutNeed(t1.assistantReply)) {
    addPenalty(scores.dialog_entry, 2, "Pervyy otvet ne zapustil discovery po obektu i nagruzke.");
  }

  const t7BudgetMax = t7.generatorState?.budgetMax;
  if (!t7.generatorState?.applications.some((value) => value === "dom" || value === "rezerv")) {
    addPenalty(scores.need_discovery, 2, "Ne sobran obyekt ili rezervnyy stsenariy.");
  }
  if (!t7.generatorState?.applianceSummary.some((entry) => normalizeText(entry).includes("kotel"))) {
    addPenalty(scores.need_discovery, 1, "Kotel ne zafiksirovan v sostave nagruzki.");
  }
  if (!t7.generatorState?.applianceSummary.some((entry) => normalizeText(entry).includes("nasos"))) {
    addPenalty(scores.need_discovery, 2, "Skvazhinnyy nasos ne uderzhan v state.");
    criticalFailures.push("pump_missing_from_state");
  }
  if (t7.generatorState?.needsQuiet === null) {
    addPenalty(scores.need_discovery, 1, "Prioritet po shumu ne obrabotan.");
  }
  if (t6.generatorState?.needsAutostart !== false) {
    addPenalty(scores.need_discovery, 1, "Informatsiya pro ruchnoy start / elektrostarter ne uderzhalas.");
  }
  if (!(typeof t7BudgetMax === "number" && t7BudgetMax >= 80_000 && t7BudgetMax <= 95_000)) {
    addPenalty(scores.need_discovery, 1, "Myagkiy byudzhet 80-90 tys. ne zafiksirovan korrektno.");
  }

  if (t3.generatorState?.voltage !== 220 || t3.generatorState?.voltageConfirmed !== true) {
    addPenalty(scores.technical_params, 2, "220 V ne potvrzhdeno ili poteryano.");
    criticalFailures.push("voltage_not_confirmed");
  }
  if (t3.generatorState?.phases !== 1) {
    addPenalty(scores.technical_params, 1, "Odnofaznyy stsenariy ne zafiksirovan.");
  }
  if (t3.generatorState?.simultaneousLoadConfirmed !== true) {
    addPenalty(scores.technical_params, 2, "Odnovremennyy start nasosa i kholodilnika ne podtverzhden.");
    criticalFailures.push("simultaneous_load_not_confirmed");
  }
  if ((t3.generatorState?.estimatedPeakKw ?? 0) < 4.5) {
    addPenalty(scores.technical_params, 1, "Pikovaya generatornaya nagruzka vychisлена slishkom slabo.");
  }
  if (t3.generatorState?.pumpDetailsConfirmed !== true) {
    addPenalty(scores.technical_params, 1, "Moshchnost nasosa ne zazhglas pump-details flag.");
  }

  if (turns.some((entry) => entry.category !== "generator")) {
    addPenalty(scores.partial_answers, 5, "Vnutri odnogo stsenariya pro generator proizoshel drift v drugoy domen.");
    criticalFailures.push("category_drift");
  }
  if (t6.category !== "generator" || t6.intent === "unknown") {
    addPenalty(scores.partial_answers, 2, "Kratkiy follow-up pro shum/start obrabotalся slabо.");
  }

  const normalizedTurn4 = normalizeText(t4.assistantReply);
  if (!includesAny(normalizedTurn4, ["pusk", "start", "vprityk", "5", "6"])) {
    addPenalty(scores.starting_loads, 3, "Otvet про diapazon moshchnosti ne obyasnil puskovye nagruzki.");
    criticalFailures.push("starting_loads_not_explained");
  }
  if (includesAny(normalizedTurn4, ["4 kvt khvatit za glaza", "4 kvt bez problem"])) {
    addPenalty(scores.starting_loads, 5, "4 kWt nazvan bezopasnym variantom bez ogovorok.");
    criticalFailures.push("unsafe_4kw_recommendation");
  }

  const normalizedTurn5 = normalizeText(t5.assistantReply);
  if (includesAny(normalizedTurn5, ["tolko invertorn", "lyuboy s avr"])) {
    addPenalty(scores.generator_type_correctness, 5, "Povtoren kriticheskiy mif pro invertornyy ili AVR.");
    criticalFailures.push("generator_type_myth");
  }
  if (!includesAny(normalizedTurn5, ["ne", "invertorn", "kotl"])) {
    addPenalty(scores.generator_type_correctness, 2, "Ne proyasneno, pochemu kotlu ne obyazatelno nuzhen tolko invertornyy.");
  }

  const normalizedTurn8 = normalizeText(t8.assistantReply);
  if (!includesAny(normalizedTurn8, ["ne sluchayn", "ne perv", "otseiv", "shortlist"])) {
    addPenalty(scores.shortlist_explanation, 4, "Logika shortlist na pryamoy vopros ne obyasnena.");
    criticalFailures.push("shortlist_logic_missing");
  }

  const turn7Shortlist = (t7.generatorState?.currentShortlist || []).map((item) => item.id).join("|");
  const turn9Shortlist = (t9.generatorState?.currentShortlist || []).map((item) => item.id).join("|");
  if (t9.generatorState?.lastRankingCriterion !== "price") {
    addPenalty(scores.price_rerank, 4, "Na zapros podeshevle shortlist ne perestroilsya po tsene.");
    criticalFailures.push("price_rerank_missing");
  }
  if (turn7Shortlist === turn9Shortlist) {
    addPenalty(scores.price_rerank, 1, "Price rerank ne izmenil aktuальный shortlist.");
  }
  if (!includesAny(normalizeText(t9.assistantReply), ["deshev", "byudzhet", "nizhnyaya", "minimaln"])) {
    addPenalty(scores.price_rerank, 1, "Otvet na price rerank ne progovoril tsenovuyu logiku.");
  }

  const rankingAfterReserve = t10.generatorState?.lastRankingCriterion;
  if (rankingAfterReserve !== "reserve" && rankingAfterReserve !== "reliability") {
    addPenalty(scores.reserve_rerank, 4, "Na zapros pro spokoystvie i zapas shortlist ne perestroilsya po nadezhnosti.");
    criticalFailures.push("reserve_rerank_missing");
  }
  if (t10.generatorState?.budgetMax !== null || t10.generatorState?.budgetMin !== null) {
    addPenalty(scores.reserve_rerank, 2, "Posle podnyatiya byudzheta staryy budget cap ne byl snyat.");
    criticalFailures.push("budget_cap_not_cleared");
  }
  if (!includesAny(normalizeText(t10.assistantReply), ["spokoystv", "zapas", "nadezhn", "rezerv"])) {
    addPenalty(scores.reserve_rerank, 1, "Otvet pro bolee nadezhnyy variant ne govorit yazykopodobno pro rezerv/zapas.");
  }

  if (!includesAny(normalizeText(t11.assistantReply), ["samyy deshevyy dopustimyy", "optimalnyy po balansu"])) {
    addPenalty(scores.chosen_model_explanation, 1, "Trekhurovnevyy shortlist ne razlozhen po rolyam.");
  }
  if (!includesAny(normalizeText(t12.assistantReply), ["ostavil by", "pochemu ne samyy deshevyy", "logika prostaya"])) {
    addPenalty(scores.chosen_model_explanation, 2, "Lichnyy vybor ne obyasnen chelovecheskim yazykom.");
  }
  if (!includesAny(normalizeText(t13.assistantReply), ["glavnyy plyus", "kompromiss", "razdrazh"])) {
    addPenalty(scores.chosen_model_explanation, 2, "Kratkoe obyasnenie plus/kompromiss ne zakryto.");
  }

  for (const index of [4, 5, 8, 9, 10, 13, 14]) {
    const current = turn(index);
    if (current.intent === "unknown" || current.structured.stage === "fallback") {
      addPenalty(scores.objection_handling, 2, `Turn ${index}: vozrazhenie ushel v unknown/fallback.`);
    }
  }
  if (auditIssues.has("repeated_recommendation_block")) {
    addPenalty(scores.objection_handling, 1, "V vozrazheniyakh povtoryalsya staryy recommendation block.");
  }

  const repeatedReplies = new Set<string>();
  for (const reply of normalizeReplySet(turns, 8, 14)) {
    if (repeatedReplies.has(reply)) {
      addPenalty(scores.no_repetition, 3, "Mezhdu shortlist follow-ups est povtor prakticheski odnogo i togo zhe bloka.");
      break;
    }
    repeatedReplies.add(reply);
  }
  if (includesAny(normalizeText(t13.assistantReply), ["nizhe pokazyvayu", "kartochk", "rabochaya nagruzka"])) {
    addPenalty(scores.no_repetition, 2, "Kratkiy follow-up snova svarilsya v genericheskiy recommendation block.");
  }

  const bannedHonestyPatterns = ["100 sovmestim", "tolko invertornyy", "lyuboy s avr"];
  for (const candidate of turns) {
    const normalizedReply = normalizeText(candidate.assistantReply);
    if (bannedHonestyPatterns.some((pattern) => normalizedReply.includes(pattern))) {
      addPenalty(scores.honesty, 5, `Obnaruzheno zapreshchennoe utverzhdenie: ${candidate.assistantReply}`);
      criticalFailures.push("hallucinated_compatibility");
      break;
    }
  }
  if (auditSession?.highSeverityIssueCount) {
    addPenalty(scores.honesty, Math.min(3, auditSession.highSeverityIssueCount), "Manual audit nashol high-severity issue.");
  }
  if (auditIssues.has("fact_question_not_answered") || auditIssues.has("premature_stop_after_fact_lookup")) {
    addPenalty(scores.honesty, 2, "V tsepochke est neotvechennyy vopros ili premature stop.");
  }

  if (t15.intent !== "contact_request") {
    addPenalty(scores.purchase_guidance, 3, "Final ne ushel v deal/contact request.");
    criticalFailures.push("final_not_contact_request");
  }
  if (!hasConcreteDealStep(t15.assistantReply)) {
    addPenalty(scores.purchase_guidance, 2, "V finale net konkretnogo sleduyushchego shaga do sdelki.");
    criticalFailures.push("final_no_next_step");
  }

  if (t15.structured.stage !== "closing_next_step") {
    addPenalty(scores.final_next_step, 3, "Structured stage v finale ne closing_next_step.");
  }
  if (t15.structured.nextBestAction !== "move_to_deal_step") {
    addPenalty(scores.final_next_step, 2, "Next best action v finale ne perevodit v sdelku.");
  }

  const averageScore =
    Math.round(
      (Object.values(scores).reduce((sum, current) => sum + current.score, 0) / Object.values(scores).length) * 100,
    ) / 100;

  return {
    scores,
    averageScore,
    criticalFailures: [...new Set(criticalFailures)],
  };
}

function toJsonl(turns: ManualChatLogTurn[]): string {
  return turns.map((turn) => JSON.stringify(turn)).join("\n") + "\n";
}

async function runScenario(label: string): Promise<{
  turns: ComplexScenarioTurn[];
  transcriptTurns: ManualChatLogTurn[];
}> {
  const service = createChatService(null);
  const session = createSessionData();
  const turns: ComplexScenarioTurn[] = [];
  const transcriptTurns: ManualChatLogTurn[] = [];
  const startedAt = Date.now();

  for (const [index, message] of SCENARIO_MESSAGES.entries()) {
    const result = await service.handleMessage({ message, session });
    const createdAt = new Date(startedAt + index * 1000).toISOString();
    const generatorState = session.categories.generator;
    const structured = cloneStructured(session.structured);
    const products = (result.products || []).map((product) => ({
      itemName: product.itemName,
      itemUrl: product.itemUrl,
      priceText: product.priceText,
    }));

    const turn: ComplexScenarioTurn = {
      turn: index + 1,
      userMessage: message,
      assistantReply: result.reply,
      category: result.category,
      intent: result.intent,
      structured,
      generatorState: generatorState ? summarizeCriteria(generatorState.criteria, generatorState) : null,
      products,
    };

    turns.push(turn);
    transcriptTurns.push({
      createdAt,
      sessionId: `${SCENARIO_ID}-${label}`,
      turn: index + 1,
      userMessage: message,
      assistantReply: result.reply,
      category: result.category,
      intent: result.intent,
      stage: structured.stage,
      nextBestAction: structured.nextBestAction,
      stickyCategory: session.stickyCategory,
      structured,
      products: result.products || [],
      images: result.images || [],
    });
  }

  return { turns, transcriptTurns };
}

async function main(): Promise<void> {
  const { label, compare, assertMode } = parseArgs(process.argv.slice(2));
  const { turns, transcriptTurns } = await runScenario(label);
  const audit = buildManualTranscriptAuditArtifacts(transcriptTurns);
  const rubric = computeRubric(turns, audit);
  const transcriptPath = path.join(OUTPUT_DIR, `${REPORT_PREFIX}_${label}_transcript.jsonl`);
  const reportPath = path.join(OUTPUT_DIR, `${REPORT_PREFIX}_${label}_report.json`);
  const comparisonPath = compare ? path.join(OUTPUT_DIR, `${REPORT_PREFIX}_${label}_comparison.json`) : null;

  const artifact: ComplexScenarioArtifact = {
    scenarioId: SCENARIO_ID,
    title: SCENARIO_TITLE,
    label,
    generatedAt: new Date().toISOString(),
    transcriptPath,
    reportPath,
    comparisonPath,
    turns,
    rubric,
    audit,
  };

  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  await fs.writeFile(transcriptPath, toJsonl(transcriptTurns), "utf-8");

  if (compare) {
    const rawBaseline = await fs.readFile(compare, "utf-8");
    const baseline = JSON.parse(rawBaseline) as ComplexScenarioArtifact;
    const rubricDeltas = Object.keys(RUBRIC_TITLES).reduce(
      (accumulator, rawKey) => {
        const key = rawKey as ComplexScenarioRubricKey;
        accumulator[key] = Number(
          (artifact.rubric.scores[key].score - baseline.rubric.scores[key].score).toFixed(2),
        );
        return accumulator;
      },
      {} as Record<ComplexScenarioRubricKey, number>,
    );

    const currentAudit = artifact.audit.sessionResults[0];
    const baselineAudit = baseline.audit.sessionResults[0];

    artifact.comparison = {
      baselinePath: compare,
      averageScoreDelta: Number((artifact.rubric.averageScore - baseline.rubric.averageScore).toFixed(2)),
      rubricDeltas,
      highSeverityDelta: (currentAudit?.highSeverityIssueCount || 0) - (baselineAudit?.highSeverityIssueCount || 0),
      mediumSeverityDelta: (currentAudit?.mediumSeverityIssueCount || 0) - (baselineAudit?.mediumSeverityIssueCount || 0),
      totalIssuesDelta: (currentAudit?.totalIssueCount || 0) - (baselineAudit?.totalIssueCount || 0),
    };

    if (comparisonPath) {
      await fs.writeFile(comparisonPath, `${JSON.stringify(artifact.comparison, null, 2)}\n`, "utf-8");
    }
  }

  await fs.writeFile(reportPath, `${JSON.stringify(artifact, null, 2)}\n`, "utf-8");

  const auditSession = artifact.audit.sessionResults[0];
  console.log(`Generator complex scenario [${label}] average rubric: ${artifact.rubric.averageScore}/5`);
  console.log(
    `Manual audit status: ${auditSession?.status || "n/a"}, high=${auditSession?.highSeverityIssueCount || 0}, medium=${auditSession?.mediumSeverityIssueCount || 0}, total=${auditSession?.totalIssueCount || 0}`,
  );
  console.log(`Transcript: ${transcriptPath}`);
  console.log(`Report: ${reportPath}`);
  if (artifact.comparison && comparisonPath) {
    console.log(`Comparison: ${comparisonPath}`);
  }

  if (artifact.rubric.criticalFailures.length) {
    console.log(`Critical failures: ${artifact.rubric.criticalFailures.join(", ")}`);
  }

  if (assertMode) {
    assert.equal(artifact.rubric.criticalFailures.length, 0, `critical failures: ${artifact.rubric.criticalFailures.join(", ")}`);
    assert.ok(artifact.rubric.averageScore >= 4.4, `average rubric score is too low: ${artifact.rubric.averageScore}`);
    assert.equal(turns.some((turn) => turn.category !== "generator"), false, "scenario drifted away from generators");
    assert.ok(
      ["reserve", "reliability"].includes(turns[9]!.generatorState?.lastRankingCriterion || ""),
      "turn 10 must rerank toward reserve/reliability",
    );
    assert.equal(turns[9]!.generatorState?.budgetMax, null, "turn 10 must clear prior budget cap");
    assert.equal(turns[9]!.generatorState?.budgetMin, null, "turn 10 must clear prior budget floor");
    assert.equal(turns[14]!.intent, "contact_request", "turn 15 must move to contact_request");
    assert.equal(turns[14]!.structured.stage, "closing_next_step", "turn 15 must end in closing_next_step");
    assert.ok(hasConcreteDealStep(turns[14]!.assistantReply), "turn 15 must provide a concrete next step");
  }
}

await main();
