import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import OpenAI from "openai";
import { createChatService, createSessionData } from "../src/chat/service.js";
import {
  buildManualTranscriptAuditArtifacts,
  type ManualChatLogTurn,
} from "../src/chat/manualTranscriptAudit.js";
import { normalizeText } from "../src/chat/text.js";

const apiKey = process.env.OPENAI_API_KEY;
if (!apiKey) {
  throw new Error("OPENAI_API_KEY is required in environment or .env");
}

const client = new OpenAI({ apiKey });
const service = createChatService(client);
const session = createSessionData();

const totalBuyerMessages = 50;
let buyerTurnCount = 0;

const buyerPersona = `You are a realistic buyer of a small retail store in Russia.
- You need a generator for backup during power outages.
- The store has lights, a cash register, a small refrigerator, and sometimes a display or a small heater.
- You care about reliability, noise, and price.
- You are curious, ask clarifying questions, and raise objections if the consultant is too fast or too general.
- Use the full dialogue history to decide the next buyer message.
- Do not invent new background details beyond the shop scenario.
- Output only the next buyer message, no analysis, no metadata, no quotes.
`;

function buildDialogueHistory(history: Array<{ role: "user" | "assistant"; content: string }>) {
  return history
    .map((entry) => `${entry.role === "user" ? "User" : "Assistant"}: ${entry.content}`)
    .join("\n");
}

async function generateBuyerMessage(history: Array<{ role: "user" | "assistant"; content: string }>) {
  const historyText = buildDialogueHistory(history);
  const prompt = [
    {
      role: "system",
      content: buyerPersona,
    },
    {
      role: "user",
      content: [
        "The conversation so far is below.",
        historyText,
        "\nNext, write the buyer's next message.",
        "Keep the buyer persona and make the next message a realistic response or question.",
        "Do not include analysis, bullet points, or any explanation.",
      ].join("\n\n"),
    },
  ];

  const response = await client.responses.create({
    model: "gpt-5.4-mini",
    input: prompt as any,
    max_output_tokens: 250,
  });

  const text = response.output_text || "";
  return text.trim();
}

async function main() {
  const history: Array<{ role: "user" | "assistant"; content: string }> = [];
  const logTurns: ManualChatLogTurn[] = [];

  const initialMessage =
    "Здравствуйте, нужен генератор для магазина как резерв на время отключений. Помогите, пожалуйста.";
  history.push({ role: "user", content: initialMessage });
  buyerTurnCount += 1;

  console.log(`Buyer[1]: ${initialMessage}`);
  const firstResult = await service.handleMessage({ message: initialMessage, session });
  console.log(`Assistant[1]: ${firstResult.reply}`);
  history.push({ role: "assistant", content: firstResult.reply });

  logTurns.push({
    createdAt: new Date().toISOString(),
    sessionId: "live_buyer_simulation",
    turn: 1,
    userMessage: initialMessage,
    assistantReply: firstResult.reply,
    category: firstResult.category,
    intent: firstResult.intent,
    stage: session.structured.stage,
    nextBestAction: session.structured.nextBestAction,
    stickyCategory: session.stickyCategory,
    structured: session.structured,
    products: firstResult.products || [],
    images: firstResult.images || [],
  });

  while (buyerTurnCount < totalBuyerMessages) {
    const buyerMessage = await generateBuyerMessage(history);
    const normalized = normalizeText(buyerMessage);
    if (!normalized) {
      throw new Error("Buyer generation returned empty message");
    }

    buyerTurnCount += 1;
    history.push({ role: "user", content: buyerMessage });
    console.log(`Buyer[${buyerTurnCount}]: ${buyerMessage}`);

    const result = await service.handleMessage({ message: buyerMessage, session });
    console.log(`Assistant[${buyerTurnCount}]: ${result.reply}`);
    history.push({ role: "assistant", content: result.reply });

    logTurns.push({
      createdAt: new Date().toISOString(),
      sessionId: "live_buyer_simulation",
      turn: buyerTurnCount,
      userMessage: buyerMessage,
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

  const artifacts = buildManualTranscriptAuditArtifacts(logTurns);
  const sessionResult = artifacts.sessionResults[0];
  const outputDir = path.join(process.cwd(), "datasets");
  await fs.mkdir(outputDir, { recursive: true });

  const transcriptPath = path.join(outputDir, "live_buyer_simulation_transcript.jsonl");
  const auditPath = path.join(outputDir, "live_buyer_simulation_audit.json");
  await fs.writeFile(transcriptPath, logTurns.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf-8");
  await fs.writeFile(auditPath, JSON.stringify(sessionResult, null, 2), "utf-8");

  console.log("\n=== Simulation complete ===");
  console.log(`Buyer messages: ${buyerTurnCount}`);
  console.log(`Final assistant intent: ${sessionResult.finalIntent}`);
  console.log(`Final assistant stage: ${sessionResult.finalStage}`);
  console.log(`Final assistant domain: ${sessionResult.finalDomain}`);
  console.log(`Session status: ${sessionResult.status}`);
  console.log(`Average score: ${sessionResult.averageScore}`);
  console.log(`Total issues: ${sessionResult.totalIssueCount}`);
  console.log(`High severity: ${sessionResult.highSeverityIssueCount}`);
  console.log(`Medium severity: ${sessionResult.mediumSeverityIssueCount}`);
  console.log(`Low severity: ${sessionResult.lowSeverityIssueCount}`);
  console.log(`Audit summary: ${sessionResult.summary.join(" | ")}`);
  console.log(`Transcript saved: ${transcriptPath}`);
  console.log(`Audit saved: ${auditPath}`);
}

main().catch((error) => {
  console.error("Live buyer simulation failed:", error);
  process.exit(1);
});
