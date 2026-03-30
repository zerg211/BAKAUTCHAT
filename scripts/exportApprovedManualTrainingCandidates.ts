import fs from "node:fs/promises";
import path from "node:path";
import type { ManualTrainingCandidateReview } from "../src/chat/manualTranscriptAudit.js";

const reviewPath = path.join(process.cwd(), "datasets", "manual_training_candidates_review.jsonl");
const approvedPath = path.join(process.cwd(), "datasets", "manual_training_candidates_approved.jsonl");

async function main() {
  let raw = "";
  try {
    raw = await fs.readFile(reviewPath, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      await fs.writeFile(approvedPath, "", "utf8");
      console.log("No manual training review candidates yet.");
      return;
    }

    throw error;
  }

  const approved = raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ManualTrainingCandidateReview)
    .filter((candidate) => candidate.approvedForTraining);

  const content = approved.map((candidate) => JSON.stringify(candidate)).join("\n");
  await fs.writeFile(approvedPath, content ? `${content}\n` : "", "utf8");

  console.log(`Approved manual training candidates exported: ${approved.length}`);
  console.log(`File: ${approvedPath}`);
}

main().catch((error) => {
  console.error("Export approved manual training candidates failed:", error);
  process.exit(1);
});

