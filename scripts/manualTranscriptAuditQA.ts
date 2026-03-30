import assert from "node:assert/strict";
import { buildManualTranscriptAuditArtifacts, type ManualChatLogTurn } from "../src/chat/manualTranscriptAudit.js";

const badSession: ManualChatLogTurn[] = [
  {
    createdAt: "2026-03-27T10:00:00.000Z",
    sessionId: "manual-bad",
    turn: 1,
    userMessage: "nuzhen generator",
    assistantReply: "Podskazhite, generator nuzhen pod dom ili dachu, i chto budet rabotat ot nego?",
    category: "generator",
    intent: "product_search",
    stage: "qualification",
    nextBestAction: "ask_followup_questions",
    structured: {
      domain: "generators",
      intent: "selection",
      stage: "qualification",
      extractedFacts: {},
      missingFacts: ["object_type", "required_devices", "voltage"],
      conversationSummary: "",
      uncertaintyFlags: [],
      nextBestAction: "ask_followup_questions",
      selectedPrompt: "generators",
      activePrompts: ["base_assistant", "router", "generators"],
    },
    products: [],
    images: [],
  },
  {
    createdAt: "2026-03-27T10:00:05.000Z",
    sessionId: "manual-bad",
    turn: 2,
    userMessage: "ya gotov",
    assistantReply:
      "Rabochaya nagruzka okolo 3.8 kvt. Nizhe pokazyvayu podhodyashchie varianty kartochkami, chtoby mozhno bylo sravnit foto i cenu.",
    category: "generator",
    intent: "refine_search",
    stage: "recommendation",
    nextBestAction: "recommend_options",
    structured: {
      domain: "generators",
      intent: "selection",
      stage: "recommendation",
      extractedFacts: {},
      missingFacts: [],
      conversationSummary: "",
      uncertaintyFlags: [],
      nextBestAction: "recommend_options",
      selectedPrompt: "generators",
      activePrompts: ["base_assistant", "router", "generators"],
    },
    products: [
      {
        itemName: "Bad Image Generator",
        itemUrl: "https://bakautprof.ru/catalog/test/bad-image-generator/",
        imageUrl: "https://bakautprof.ru/local/templates/bakaut/logo.png",
        priceText: "100 000 ₽",
        facts: [],
        benefit: "Bad image",
      },
    ],
    images: [],
  },
  {
    createdAt: "2026-03-27T10:00:10.000Z",
    sessionId: "manual-bad",
    turn: 3,
    userMessage: "skolko potrebliaet benzina sunreka 4000is?",
    assistantReply: "Po odnomu nazvaniyu nadezhno skazat ne mogu, prishlite ssylku ili pasport.",
    category: "generator",
    intent: "consultation",
    stage: "qualification",
    nextBestAction: "answer_with_context",
    structured: {
      domain: "generators",
      intent: "technical_question",
      stage: "qualification",
      extractedFacts: {},
      missingFacts: [],
      conversationSummary: "",
      uncertaintyFlags: [],
      nextBestAction: "answer_with_context",
      selectedPrompt: "generators",
      activePrompts: ["base_assistant", "router", "generators"],
    },
    products: [],
    images: [],
  },
];

const goodSession: ManualChatLogTurn[] = [
  {
    createdAt: "2026-03-27T11:00:00.000Z",
    sessionId: "manual-good",
    turn: 1,
    userMessage: "privet, nuzhen generator",
    assistantReply: "Podskazhite, generator nuzhen pod dom ili dachu, i chto budet rabotat ot nego v pervuyu ochered?",
    category: "generator",
    intent: "product_search",
    stage: "qualification",
    nextBestAction: "ask_followup_questions",
    structured: {
      domain: "generators",
      intent: "selection",
      stage: "qualification",
      extractedFacts: {},
      missingFacts: ["object_type", "required_devices"],
      conversationSummary: "",
      uncertaintyFlags: [],
      nextBestAction: "ask_followup_questions",
      selectedPrompt: "generators",
      activePrompts: ["base_assistant", "router", "generators"],
    },
    products: [],
    images: [],
  },
  {
    createdAt: "2026-03-27T11:00:10.000Z",
    sessionId: "manual-good",
    turn: 2,
    userMessage: "dlya dachi, nasos i holodilnik, vse 220",
    assistantReply:
      "Ponyal. Chtoby ne promakhnutsya po nasosu, utochnite, eto skvazhinnyy, drenazhnyy ili tsirkulyatsionnyy nasos, i chto iz etogo rabotaet odnovremenno. Esli hotite, posle etogo srazu soberu shortlist.",
    category: "generator",
    intent: "consultation",
    stage: "qualification",
    nextBestAction: "ask_followup_questions",
    structured: {
      domain: "generators",
      intent: "selection",
      stage: "qualification",
      extractedFacts: {},
      missingFacts: ["pump_details", "simultaneous_load"],
      conversationSummary: "",
      uncertaintyFlags: [],
      nextBestAction: "ask_followup_questions",
      selectedPrompt: "generators",
      activePrompts: ["base_assistant", "router", "generators"],
    },
    products: [],
    images: [],
  },
  {
    createdAt: "2026-03-27T11:00:20.000Z",
    sessionId: "manual-good",
    turn: 3,
    userMessage: "skvazhinnyy, nasos i holodilnik mogut startovat vmeste",
    assistantReply:
      "Po vashey zadache uzhe mozhno predmetno smotret modeli. Nizhe ostavlyayu 3 kartochki iz kataloga s foto modeli i tsenoy. Esli hotite, sleduyushchim soobshcheniem korotko sravnyu deshevyy, optimalnyy i variant s zapasom.",
    category: "generator",
    intent: "product_search",
    stage: "recommendation",
    nextBestAction: "recommend_options",
    structured: {
      domain: "generators",
      intent: "selection",
      stage: "recommendation",
      extractedFacts: {},
      missingFacts: [],
      conversationSummary: "",
      uncertaintyFlags: [],
      nextBestAction: "recommend_options",
      selectedPrompt: "generators",
      activePrompts: ["base_assistant", "router", "generators"],
    },
    products: [
      {
        itemName: "SUNREKA G4000iS",
        itemUrl: "https://bakautprof.ru/catalog/invertornye_generatory/generator_benzinovyy_invertornyy_sunreka_g4000is_3_5_kvt/",
        imageUrl: "https://bakautprof.ru/upload/iblock/abc/sunreka-g4000is.jpg",
        priceText: "43 944 ₽",
        facts: ["3.5 кВт"],
        benefit: "Тихий формат",
      },
    ],
    images: [
      {
        url: "https://bakautprof.ru/upload/iblock/abc/sunreka-g4000is.jpg",
        alt: "SUNREKA G4000iS",
        itemName: "SUNREKA G4000iS",
        itemUrl: "https://bakautprof.ru/catalog/invertornye_generatory/generator_benzinovyy_invertornyy_sunreka_g4000is_3_5_kvt/",
      },
    ],
  },
];

const artifacts = buildManualTranscriptAuditArtifacts([...badSession, ...goodSession]);

assert.equal(artifacts.summary.sessions, 2, "manual transcript audit must group turns into sessions");
assert.equal(artifacts.summary.failed, 1, "bad session must fail the audit");
assert.equal(artifacts.summary.passed, 1, "good session must pass the audit");

const badAudit = artifacts.sessionResults.find((session) => session.sessionId === "manual-bad");
assert.ok(badAudit, "bad session must be present in audit results");
assert.ok(
  badAudit!.turns.some((turn) => turn.issues.some((issue) => issue.code === "closing_not_triggered")),
  "manual audit must flag missing closing transition",
);
assert.ok(
  badAudit!.turns.some((turn) => turn.issues.some((issue) => issue.code === "product_image_generic")),
  "manual audit must flag generic product image",
);
assert.ok(
  badAudit!.turns.some((turn) => turn.issues.some((issue) => issue.code === "premature_stop_after_fact_lookup")),
  "manual audit must flag premature stop in fact lookup chain",
);

assert.ok(artifacts.regressionCandidates.length >= 1, "failing sessions must produce regression candidates");

const goodTrainingCandidate = artifacts.trainingCandidates.find((candidate) => candidate.sourceSessionId === "manual-good");
assert.ok(goodTrainingCandidate, "good session must produce a review-only training candidate");
assert.equal(goodTrainingCandidate!.approvedForTraining, false, "manual training candidates must stay review-only");

console.log("Manual transcript audit QA passed.");

