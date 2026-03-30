import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { resetApplianceKnowledgeCache } from "../src/chat/applianceKnowledge.js";
import { createChatService, createSessionData } from "../src/chat/service.js";
import { normalizeText } from "../src/chat/text.js";

const knowledgePath = path.resolve(process.cwd(), "data", "applianceKnowledge.json");

type FakeResponsesClient = {
  responses: {
    create: (payload: { input?: Array<{ role: string; content: string }> }) => Promise<{ output_text: string }>;
  };
};

function createFakeClient(): FakeResponsesClient {
  return {
    responses: {
      async create(payload) {
        const fullPrompt = (payload.input || []).map((item) => item.content).join("\n\n");
        if (!fullPrompt.toLowerCase().includes("насос: daewoo dgp 4000") && !fullPrompt.toLowerCase().includes("pump: daewoo dgp 4000")) {
          return { output_text: "" };
        }

        return {
          output_text: JSON.stringify({
            label: "Daewoo DGP 4000",
            brand: "Daewoo",
            model: "DGP 4000",
            runningWatts: 1100,
            startupWatts: 2600,
            confidence: "medium",
            note: "Для расчета генератора беру умеренный рабочий режим и типичный стартовый пик для бытового насоса этой модели.",
          }),
        };
      },
    },
  };
}

async function runSequence(useClient: boolean) {
  const service = createChatService((useClient ? createFakeClient() : null) as any);
  const session = createSessionData();

  await service.handleMessage({ message: "nuzhen generator", session });
  await service.handleMessage({ message: "dlya dachi nasos holodilnik i 2 lampochki", session });
  await service.handleMessage({ message: "vse 220, nasos i holodilnik mogut startovat vmeste", session });
  const result = await service.handleMessage({ message: "Daewoo DGP 4000", session });

  return { result, session };
}

const original = await readFile(knowledgePath, "utf8").catch(() => '{\n  "appliances": {}\n}\n');
const originalFetch = globalThis.fetch;

try {
  await writeFile(knowledgePath, '{\n  "appliances": {}\n}\n', "utf8");
  await resetApplianceKnowledgeCache();
  globalThis.fetch = (async () => {
    throw new Error("network disabled in appliance LLM QA");
  }) as typeof fetch;

  const firstRun = await runSequence(true);
  const firstReply = normalizeText(firstRun.result.reply);
  assert.ok(firstReply.includes("daewoo dgp 4000"), "reply must mention resolved pump model");
  assert.ok(firstReply.includes("1100") || firstReply.includes("2600"), "reply must mention resolved pump power");
  assert.ok((firstRun.result.products?.length || 0) >= 1, "resolved pump model must allow moving to recommendation");
  assert.equal(firstRun.session.categories.generator?.criteria.pumpDetailsConfirmed, true);
  assert.ok(
    (firstRun.session.categories.generator?.criteria.applianceKnowledgeNotes.length || 0) >= 1,
    "resolved appliance note must be stored in criteria",
  );

  const persistedAfterFirstRun = JSON.parse(await readFile(knowledgePath, "utf8")) as {
    appliances: Record<string, unknown>;
  };
  assert.ok(
    Object.keys(persistedAfterFirstRun.appliances).some((key) => key.includes("daewoo dgp 4000")),
    "LLM-resolved pump model must be persisted for reuse",
  );

  const secondRun = await runSequence(false);
  const secondReply = normalizeText(secondRun.result.reply);
  assert.ok(secondReply.includes("sohranennym dannym"), "second run must reuse persisted appliance knowledge");
  assert.ok(secondReply.includes("daewoo dgp 4000"), "second run must still mention the pump model");
  assert.ok((secondRun.result.products?.length || 0) >= 1, "persisted appliance knowledge must still produce a recommendation");
} finally {
  globalThis.fetch = originalFetch;
  await writeFile(knowledgePath, original, "utf8");
  await resetApplianceKnowledgeCache();
}

console.log("Appliance knowledge QA passed.");
