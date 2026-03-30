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
        const fullPrompt = (payload.input || []).map((item) => item.content).join("\n\n").toLowerCase();
        if (!fullPrompt.includes("lg ga-b459secl") && !fullPrompt.includes("lg ga b459secl")) {
          return { output_text: "" };
        }

        return {
          output_text: JSON.stringify({
            label: "LG GA-B459SECL",
            brand: "LG",
            model: "GA-B459SECL",
            runningWatts: 180,
            startupWatts: 900,
            confidence: "medium",
            note: "Для расчета генератора беру бытовой холодильник этой модели с умеренной рабочей нагрузкой и пуском компрессора.",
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
  await service.handleMessage({ message: "dlya dachi holodilnik i 2 lampochki", session });
  await service.handleMessage({ message: "vse 220, holodilnik rabotaet vmeste so svetom", session });
  const result = await service.handleMessage({ message: "LG GA-B459SECL", session });

  return { result, session };
}

const original = await readFile(knowledgePath, "utf8").catch(() => '{\n  "appliances": {}\n}\n');

try {
  await writeFile(knowledgePath, '{\n  "appliances": {}\n}\n', "utf8");
  await resetApplianceKnowledgeCache();

  const firstRun = await runSequence(true);
  const firstReply = normalizeText(firstRun.result.reply);
  assert.ok(firstReply.includes("lg ga b459secl"), "reply must mention the resolved appliance model");
  assert.ok(firstReply.includes("180") || firstReply.includes("900"), "reply must mention resolved appliance power");
  assert.equal(firstRun.session.categories.generator?.criteria.pumpDetailsConfirmed, null);
  assert.ok(
    (firstRun.session.categories.generator?.criteria.applianceKnowledgeNotes.length || 0) >= 1,
    "generic appliance note must be stored in criteria",
  );

  const persistedAfterFirstRun = JSON.parse(await readFile(knowledgePath, "utf8")) as {
    appliances: Record<string, { deviceType?: string; source?: string }>;
  };
  const genericEntryKey = Object.keys(persistedAfterFirstRun.appliances).find((key) => key.includes("lg ga b459secl"));
  assert.ok(genericEntryKey, "generic appliance model must be persisted for reuse");
  assert.equal(persistedAfterFirstRun.appliances[genericEntryKey!]?.deviceType, "appliance");

  const secondRun = await runSequence(false);
  const secondReply = normalizeText(secondRun.result.reply);
  assert.ok(secondReply.includes("sohranennym dannym"), "second run must reuse persisted appliance knowledge");
  assert.ok(secondReply.includes("lg ga b459secl"), "second run must still mention the appliance model");
} finally {
  await writeFile(knowledgePath, original, "utf8");
  await resetApplianceKnowledgeCache();
}

console.log("Appliance generic knowledge QA passed.");
