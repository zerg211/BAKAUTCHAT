import { runManualTranscriptAudit } from "../src/chat/manualTranscriptAudit.js";

async function main() {
  const result = await runManualTranscriptAudit();

  console.log(
    `Manual transcript audit done. Sessions: ${result.sessions}, passed: ${result.passed}, warnings: ${result.warnings}, failed: ${result.failed}`,
  );
  console.log(`Regression candidates: ${result.regressionCandidates}`);
  console.log(`Training review candidates: ${result.trainingCandidatesForReview}`);
  console.log(`Transcript log: ${result.transcriptPath}`);
  console.log(`Audit runs: ${result.auditRunsPath}`);
  console.log(`Failures: ${result.failuresPath}`);
  console.log(`Regression candidates file: ${result.regressionCandidatesPath}`);
  console.log(`Training review file: ${result.trainingReviewPath}`);
  console.log(`Summary: ${result.summaryPath}`);
}

main().catch((error) => {
  console.error("Manual transcript audit failed:", error);
  process.exit(1);
});

