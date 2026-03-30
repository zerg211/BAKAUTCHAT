import path from "node:path";
import {
  countEvalScenariosByCategory,
  loadEvalScenarios,
  saveEvalScenarios,
} from "./evalScenarioUtils.js";

function countTotalScenarios(counts: Record<string, number>): number {
  return Object.values(counts).reduce((sum, count) => sum + count, 0);
}

async function main() {
  const datasetPath = path.join(process.cwd(), "datasets", "eval_scenarios.jsonl");
  const scenarios = await loadEvalScenarios(datasetPath);

  await saveEvalScenarios(datasetPath, scenarios);

  const counts = countEvalScenariosByCategory(scenarios);
  console.log(`Eval scenarios normalized at ${datasetPath}`);
  console.log(`Total scenarios: ${countTotalScenarios(counts)}`);
  for (const [category, count] of Object.entries(counts)) {
    console.log(`  ${category}: ${count}`);
  }
}

main().catch((error) => {
  console.error("Failed to generate eval scenarios:", error);
  process.exit(1);
});
