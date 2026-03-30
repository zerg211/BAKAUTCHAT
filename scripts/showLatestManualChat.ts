import fs from "node:fs/promises";
import path from "node:path";
import type { ManualAuditSessionResult } from "../src/chat/manualTranscriptAudit.js";

type ManualChatTurn = {
  createdAt: string;
  sessionId: string;
  turn: number;
  userMessage: string;
  assistantReply: string;
  category: string;
  intent: string;
  stage: string;
  products?: Array<{ itemName?: string }>;
};

const transcriptPath = path.join(process.cwd(), "datasets", "manual_chat_runs.jsonl");
const auditPath = path.join(process.cwd(), "datasets", "manual_chat_audit_runs.jsonl");

function parseTurns(raw: string): ManualChatTurn[] {
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ManualChatTurn);
}

async function main() {
  let raw = "";
  try {
    raw = await fs.readFile(transcriptPath, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") {
      console.log("Manual chat transcript is empty.");
      return;
    }

    throw error;
  }
  const turns = parseTurns(raw);

  if (!turns.length) {
    console.log("Manual chat transcript is empty.");
    return;
  }

  const latestSessionId = turns[turns.length - 1]!.sessionId;
  const sessionTurns = turns.filter((turn) => turn.sessionId === latestSessionId);
  let audit: ManualAuditSessionResult | null = null;

  try {
    const rawAudit = await fs.readFile(auditPath, "utf8");
    audit =
      rawAudit
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ManualAuditSessionResult)
        .find((entry) => entry.sessionId === latestSessionId) || null;
  } catch (error: any) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }

  console.log(`Latest manual session: ${latestSessionId}`);
  console.log(`Turns: ${sessionTurns.length}`);
  if (audit) {
    console.log(`Audit: ${audit.status}, avgScore=${audit.averageScore}, issues=${audit.totalIssueCount}`);
    if (audit.summary.length) {
      console.log(`Top findings: ${audit.summary.join(" | ")}`);
    }
  } else {
    console.log("Audit: not generated yet.");
  }

  for (const turn of sessionTurns) {
    console.log(`\n[${turn.turn}] ${turn.createdAt}`);
    console.log(`U: ${turn.userMessage}`);
    console.log(`A (${turn.category}/${turn.intent}/${turn.stage}): ${turn.assistantReply}`);
    if (turn.products?.length) {
      console.log(`Products: ${turn.products.map((product) => product.itemName).filter(Boolean).join(" | ")}`);
    }
    const auditedTurn = audit?.turns.find((entry) => entry.turn === turn.turn);
    if (auditedTurn?.issues.length) {
      console.log(`Audit turn score: ${auditedTurn.overallScore}`);
      for (const issue of auditedTurn.issues) {
        console.log(`- [${issue.severity}] ${issue.code}: ${issue.message}`);
      }
    }
  }
}

main().catch((error) => {
  console.error("Manual chat transcript review error:", error);
  process.exit(1);
});
