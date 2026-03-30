import assert from "node:assert/strict";
import { catalogStore } from "../src/chat/catalog.js";
import { getPersistedKnowledge } from "../src/chat/knowledgeStore.js";
import { resolveExplicitItem } from "../src/chat/references.js";
import { createChatService, createSessionData } from "../src/chat/service.js";
import { normalizeText } from "../src/chat/text.js";

const modelQuestion = "skolko potreblyaet benzina sunreka 4000is?";
const item = resolveExplicitItem(normalizeText(modelQuestion), "general", catalogStore);

assert.ok(item, "SUNREKA G4000iS must resolve from brand + model tokens");

const service = createChatService(null);
const session = createSessionData();

const fuelReply = await service.handleMessage({ message: modelQuestion, session });
assert.equal(fuelReply.category, "generator");
assert.equal(fuelReply.intent, "consultation");
assert.match(fuelReply.reply, /2[.,]32/, "fuel-consumption reply must include the verified fuel figure");

const normalizedFuelReply = normalizeText(fuelReply.reply);
assert.equal(
  normalizedFuelReply.includes("pasport"),
  false,
  "fuel-consumption reply must not stop early and ask for a passport when verified data is already available",
);
assert.equal(
  normalizedFuelReply.includes("ssylk"),
  false,
  "fuel-consumption reply must not stop early and ask the user for a link when verified data is already available",
);

let knowledge = await getPersistedKnowledge(item!.id);
assert.ok(knowledge?.facts, "verified fact lookup must persist product facts");
assert.equal(knowledge?.facts?.fuelConsumptionLph, 2.32);
assert.ok(
  knowledge?.factSources?.fuelConsumptionLph &&
    ["catalog_verified", "website_verified"].includes(knowledge.factSources.fuelConsumptionLph.source),
  "fuel-consumption fact must be persisted only with verified provenance",
);

const noiseReply = await service.handleMessage({ message: "kakoy uroven shuma sunreka 4000is?", session });
assert.equal(noiseReply.category, "generator");
assert.equal(noiseReply.intent, "consultation");

knowledge = await getPersistedKnowledge(item!.id);
const hasVerifiedNoise = knowledge?.factSources?.noiseLevelDb;

if (hasVerifiedNoise) {
  assert.ok(
    ["catalog_verified", "website_verified"].includes(hasVerifiedNoise.source),
    "if noise data becomes available later, it still must be persisted only as verified data",
  );
} else {
  const normalizedNoiseReply = normalizeText(noiseReply.reply);
  assert.ok(
    normalizedNoiseReply.includes("podtverzhden") ||
      normalizedNoiseReply.includes("ne vizhu") ||
      normalizedNoiseReply.includes("ne vydumyvat"),
    "missing-fact reply must stay honest when noise data is still unverified",
  );
  assert.ok(
    knowledge?.negativeLookups?.noise,
    "missing verified fact should leave a negative lookup marker instead of persisting an invented value",
  );
}

console.log("Product fact lookup QA passed.");
