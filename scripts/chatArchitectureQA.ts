import assert from "node:assert/strict";
import { getPrompt } from "../src/chat/promptManager.js";
import { createChatService, createSessionData } from "../src/chat/service.js";

const service = createChatService(null);

function expectPromptLoaded(name: Parameters<typeof getPrompt>[0]): void {
  const content = getPrompt(name);
  assert.ok(content.length > 40, `prompt ${name} must be loaded from prompts/`);
}

expectPromptLoaded("base_assistant");
expectPromptLoaded("router");
expectPromptLoaded("generators");
expectPromptLoaded("fallback");
expectPromptLoaded("compaction");

const session = createSessionData();

await service.handleMessage({ message: "nuzhen generator", session });

assert.equal(session.structured.domain, "generators", "router must map generator request to generators domain");
assert.equal(session.structured.selectedPrompt, "generators", "generator flow must select generators prompt");
assert.ok(session.structured.activePrompts.includes("base_assistant"));
assert.ok(session.structured.activePrompts.includes("router"));
assert.ok(session.structured.activePrompts.includes("generators"));
assert.equal(session.structured.nextBestAction, "ask_followup_questions");
assert.equal(session.structured.stage, "discovery");

await service.handleMessage({
  message: "dlya dachi nasos holodilnik i 3 lampochki",
  session,
});

assert.equal(session.structured.domain, "generators");
assert.equal(session.structured.selectedPrompt, "generators");
assert.ok(session.structured.missingFacts.includes("voltage"), "missing voltage must be tracked in structured state");
assert.ok(
  session.structured.missingFacts.includes("simultaneous_load"),
  "missing simultaneous load must be tracked in structured state",
);
assert.equal(session.structured.nextBestAction, "ask_followup_questions");
assert.ok(
  session.structured.conversationSummary.includes("Следующий лучший шаг"),
  "structured summary must contain next best action",
);

await service.handleMessage({
  message: "vse 220, nasos i holodilnik mogut startovat vmeste",
  session,
});

assert.equal(session.structured.domain, "generators");
assert.equal(session.structured.stage, "qualification", "generic pump should add one more qualification step");
assert.equal(session.structured.nextBestAction, "ask_followup_questions");
assert.equal(session.structured.selectedPrompt, "generators");
assert.ok(session.structured.missingFacts.includes("pump_details"), "pump details must be tracked when pump is generic");
assert.ok(
  !session.structured.missingFacts.includes("voltage"),
  "voltage must stop being missing after confirmation",
);

await service.handleMessage({
  message: "model nasosa ne znayu",
  session,
});

assert.equal(session.structured.domain, "generators");
assert.equal(session.structured.stage, "recommendation", "state must move to recommendation after explicit assumption");
assert.equal(session.structured.nextBestAction, "recommend_options");
assert.ok(session.categories.generator?.candidatePool.length, "candidate pool must be stored in session state");
assert.ok(session.categories.generator?.currentShortlist.length, "current shortlist must be stored in session state");
assert.equal(session.categories.generator?.shortlistStrategy, "initial");

await service.handleMessage({
  message: "pochemu invertornye",
  session,
});

assert.equal(session.structured.domain, "generators");
assert.equal(session.structured.stage, "objection_handling");
assert.equal(session.structured.nextBestAction, "answer_with_context");

await service.handleMessage({
  message: "kak prigotovit lazanyu",
  session,
});

assert.equal(session.structured.selectedPrompt, "fallback", "offtopic turn must move to fallback prompt");
assert.ok(session.structured.activePrompts.includes("fallback"));

console.log("Chat architecture QA checks passed.");
