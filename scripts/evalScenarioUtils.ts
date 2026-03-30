import fs from "node:fs/promises";
import type { ConversationStage } from "../src/chat/types.js";

export type EvalScenarioCategory =
  | "generator"
  | "plate"
  | "diamond"
  | "spare_parts"
  | "multi_turn"
  | "stress";

export type EvalScenario = {
  id: string;
  title: string;
  category: EvalScenarioCategory;
  messages: string[];
  expected?: {
    domain?: string;
    intent?: string;
    stage?: ConversationStage;
  };
  scenario_role?: string;
  is_seed_scenario?: boolean;
};

const CATEGORY_ALIASES: Record<string, EvalScenarioCategory> = {
  generator: "generator",
  generators: "generator",
  gen: "generator",
  plate: "plate",
  plates: "plate",
  vibroplate: "plate",
  diamond: "diamond",
  disk: "diamond",
  disks: "diamond",
  diamond_disks: "diamond",
  spare_parts: "spare_parts",
  spareparts: "spare_parts",
  spare_part: "spare_parts",
  part: "spare_parts",
  parts: "spare_parts",
  multi_turn: "multi_turn",
  multi_turns: "multi_turn",
  multi_turn_dialog: "multi_turn",
  multiturn: "multi_turn",
  stress: "stress",
  stress_test: "stress",
};

const VALID_STAGES = new Set<ConversationStage>([
  "greeting",
  "discovery",
  "qualification",
  "recommendation",
  "objection_handling",
  "closing_next_step",
  "fallback",
]);

function normalizeCategoryToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, context: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${context}: expected non-empty string`);
  }

  return value.trim();
}

function normalizeCategory(value: unknown, context: string): EvalScenarioCategory {
  const raw = assertNonEmptyString(value, `${context}.category`);
  const category = CATEGORY_ALIASES[normalizeCategoryToken(raw)];

  if (!category) {
    throw new Error(`${context}.category: unsupported category "${raw}"`);
  }

  return category;
}

function normalizeMessages(value: unknown, context: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${context}.messages: expected non-empty string array`);
  }

  return value.map((message, index) => assertNonEmptyString(message, `${context}.messages[${index}]`));
}

function normalizeExpected(
  value: unknown,
  context: string,
): EvalScenario["expected"] | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new Error(`${context}.expected: expected object`);
  }

  const expected: NonNullable<EvalScenario["expected"]> = {};

  if (value.domain !== undefined) {
    expected.domain = assertNonEmptyString(value.domain, `${context}.expected.domain`);
  }

  if (value.intent !== undefined) {
    expected.intent = assertNonEmptyString(value.intent, `${context}.expected.intent`);
  }

  if (value.stage !== undefined) {
    const stage = assertNonEmptyString(value.stage, `${context}.expected.stage`) as ConversationStage;
    if (!VALID_STAGES.has(stage)) {
      throw new Error(`${context}.expected.stage: unsupported stage "${stage}"`);
    }
    expected.stage = stage;
  }

  return Object.keys(expected).length ? expected : undefined;
}

export function normalizeEvalScenario(raw: unknown, context: string): EvalScenario {
  if (!isRecord(raw)) {
    throw new Error(`${context}: expected object`);
  }

  const scenario: EvalScenario = {
    id: assertNonEmptyString(raw.id, `${context}.id`),
    title: assertNonEmptyString(raw.title, `${context}.title`),
    category: normalizeCategory(raw.category, context),
    messages: normalizeMessages(raw.messages, context),
  };

  const expected = normalizeExpected(raw.expected, context);
  if (expected) {
    scenario.expected = expected;
  }

  if (raw.scenario_role !== undefined) {
    scenario.scenario_role = assertNonEmptyString(raw.scenario_role, `${context}.scenario_role`);
  }

  if (raw.is_seed_scenario !== undefined) {
    if (typeof raw.is_seed_scenario !== "boolean") {
      throw new Error(`${context}.is_seed_scenario: expected boolean`);
    }
    scenario.is_seed_scenario = raw.is_seed_scenario;
  }

  return scenario;
}

export function parseEvalScenariosJsonl(content: string, sourceLabel: string): EvalScenario[] {
  const scenarios: EvalScenario[] = [];
  const seenIds = new Set<string>();

  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const lineNumber = index + 1;
    const line = rawLine.trim();

    if (!line) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${sourceLabel}: line ${lineNumber} is not valid JSON (${reason})`);
    }

    const scenario = normalizeEvalScenario(parsed, `${sourceLabel}: line ${lineNumber}`);

    if (seenIds.has(scenario.id)) {
      throw new Error(`${sourceLabel}: duplicate scenario id "${scenario.id}"`);
    }

    seenIds.add(scenario.id);
    scenarios.push(scenario);
  }

  return scenarios;
}

export async function loadEvalScenarios(datasetPath: string): Promise<EvalScenario[]> {
  const raw = await fs.readFile(datasetPath, "utf-8");
  return parseEvalScenariosJsonl(raw, datasetPath);
}

export function serializeEvalScenarios(scenarios: ReadonlyArray<EvalScenario>): string {
  return scenarios.map((scenario) => JSON.stringify(scenario)).join("\n");
}

export async function saveEvalScenarios(
  datasetPath: string,
  scenarios: ReadonlyArray<EvalScenario>,
): Promise<void> {
  await fs.writeFile(datasetPath, serializeEvalScenarios(scenarios), "utf-8");
}

export function isAutoEvalScenario(scenario: Pick<EvalScenario, "title">): boolean {
  return /^Auto scenario \d+ \(/.test(scenario.title);
}

export function countEvalScenariosByCategory(
  scenarios: ReadonlyArray<Pick<EvalScenario, "category">>,
): Record<EvalScenarioCategory, number> {
  const counts: Record<EvalScenarioCategory, number> = {
    generator: 0,
    plate: 0,
    diamond: 0,
    spare_parts: 0,
    multi_turn: 0,
    stress: 0,
  };

  for (const scenario of scenarios) {
    counts[scenario.category] += 1;
  }

  return counts;
}
