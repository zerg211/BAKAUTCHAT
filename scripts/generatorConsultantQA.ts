import assert from "node:assert/strict";
import { catalogStore } from "../src/chat/catalog.js";
import { getPreferredCatalogItemImages, isSuspiciouslySharedCatalogImageUrl } from "../src/chat/catalogImageHeuristics.js";
import { isRelevantProductImageUrl } from "../src/chat/productImages.js";
import { createChatService, createSessionData } from "../src/chat/service.js";
import { normalizeText } from "../src/chat/text.js";

type HandleMessageResult = Awaited<ReturnType<ReturnType<typeof createChatService>["handleMessage"]>>;

type StepExpectation = {
  message: string;
  assertResult: (result: HandleMessageResult, session: ReturnType<typeof createSessionData>) => void;
};

function expectIncludes(text: string, parts: string[], label: string): void {
  const lowered = text.toLowerCase();
  const missing = parts.filter((part) => !lowered.includes(part.toLowerCase()));

  assert.equal(
    missing.length,
    0,
    `${label}: reply is missing expected parts: ${missing.join(", ")}\nReply: ${text}`,
  );
}

function expectNormalizedIncludes(text: string, parts: string[], label: string): void {
  const normalized = normalizeText(text);
  const missing = parts.filter((part) => !normalized.includes(normalizeText(part)));

  assert.equal(
    missing.length,
    0,
    `${label}: normalized reply is missing expected parts: ${missing.join(", ")}\nReply: ${text}`,
  );
}

function expectNormalizedExcludes(text: string, parts: string[], label: string): void {
  const normalized = normalizeText(text);
  const present = parts.filter((part) => normalized.includes(normalizeText(part)));

  assert.equal(
    present.length,
    0,
    `${label}: reply unexpectedly contains parts: ${present.join(", ")}\nReply: ${text}`,
  );
}

function expectRelevantProductImages(result: HandleMessageResult, label: string): void {
  const products = result.products || [];
  const imageToItems = new Map<string, Set<string>>();

  for (const product of products) {
    assert.ok(product.imageUrl, `${label}: product card must include a model image for ${product.itemName}`);
    assert.ok(
      isRelevantProductImageUrl(product.imageUrl!),
      `${label}: image must point to a model photo instead of a generic asset for ${product.itemName}: ${product.imageUrl}`,
    );
    assert.equal(
      isSuspiciouslySharedCatalogImageUrl(product.imageUrl!),
      false,
      `${label}: image must not be a suspicious shared asset reused across the catalog: ${product.itemName} -> ${product.imageUrl}`,
    );

    const item = catalogStore.items.find((entry) => entry.url === product.itemUrl);
    assert.ok(item, `${label}: product URL must resolve to a catalog item: ${product.itemUrl}`);

    const localImages = getPreferredCatalogItemImages(item!);
    assert.ok(localImages.length > 0, `${label}: catalog item must keep model images: ${item!.name}`);
    assert.ok(
      localImages.includes(product.imageUrl!),
      `${label}: card image must match the preferred model-image set for ${item!.name}`,
    );

    const bucket = imageToItems.get(product.imageUrl!) || new Set<string>();
    bucket.add(product.itemUrl);
    imageToItems.set(product.imageUrl!, bucket);
  }

  if (products.length >= 3) {
    assert.equal(
      [...imageToItems.values()].some((itemUrls) => itemUrls.size >= 3),
      false,
      `${label}: the same image must not be reused across 3+ different shortlisted products`,
    );
  }
}

async function runScenario(title: string, steps: StepExpectation[]): Promise<void> {
  const service = createChatService(null);
  const session = createSessionData();

  for (const step of steps) {
    const result = await service.handleMessage({ message: step.message, session });
    step.assertResult(result, session);
  }

  console.log(`PASS ${title}`);
}

let previousShortlistIds: string[] = [];

await runScenario("mandatory clarification before generator recommendation", [
  {
    message: "privet nuzhen generator",
    assertResult(result, session) {
      assert.equal(result.category, "generator");
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.domain, "generators");
      assert.equal(session.structured.selectedPrompt, "generators");
      assert.notEqual(result.intent, "greeting", "greeting with purchase need must not stay in pure greeting");
      expectNormalizedIncludes(result.reply, ["generator nuzhen", "chto imenno budet rabotat"], "generator opener");
    },
  },
  {
    message: "dlya dachi nasos holodilnik i 3 lampochki",
    assertResult(result, session) {
      assert.equal(result.category, "generator");
      assert.equal(result.products?.length || 0, 0, "must not recommend before mandatory clarifications");
      assert.ok(session.structured.missingFacts.includes("voltage"));
      assert.ok(session.structured.missingFacts.includes("simultaneous_load"));
      expectIncludes(result.reply, ["220", "одновременно"], "mandatory clarify");
    },
  },
  {
    message: "vse 220, nasos i holodilnik mogut startovat vmeste",
    assertResult(result, session) {
      assert.equal(result.category, "generator");
      assert.equal(result.products?.length || 0, 0, "must still clarify generic pump details before final recommendation");
      assert.equal(session.structured.stage, "qualification");
      expectNormalizedIncludes(result.reply, ["nasos", "model", "moshchnost"], "pump clarification");
      expectIncludes(result.reply, ["рабочая нагрузка", "пусковой пик"], "recommendation intro");
    },
  },
  {
    message: "model nasosa ne znayu",
    assertResult(result, session) {
      assert.equal(result.category, "generator");
      assert.ok((result.products?.length || 0) >= 2, "must recommend relevant models after mandatory clarifications are answered");
      expectRelevantProductImages(result, "mandatory clarification recommendation");
      assert.ok(
        (session.categories.generator?.candidatePool.length || 0) >= 10,
        "generator recommendation must keep a broad candidate pool instead of collapsing to 1-2 models",
      );
      assert.ok(
        (session.categories.generator?.currentShortlist.length || 0) >= 3,
        "default generator shortlist must keep several real alternatives when the pool allows it",
      );
      assert.ok(session.categories.generator?.candidatePool.length, "candidate pool must be saved after recommendation");
      assert.ok(session.categories.generator?.currentShortlist.length, "current shortlist must be saved after recommendation");
      assert.equal(session.structured.stage, "recommendation");
      assert.equal(session.structured.nextBestAction, "recommend_options");
      expectNormalizedIncludes(result.reply, ["srednemu bytovomu nasosu", "0.8 kvt"], "assumption intro");
    },
  },
  {
    message: "vsego 2 varianta?",
    assertResult(result) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0, "variant count follow-up must answer, not resend cards");
      expectNormalizedIncludes(
        result.reply,
        ["seychas", "ne sluchaynoe ogranichenie", "otseivayu"],
        "variant count explanation",
      );
    },
  },
]);

await runScenario("recommended generator follow-ups stay in context", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi nasos holodilnik i 2 lampochki",
    assertResult() {},
  },
  {
    message: "vse 220, nasos i holodilnik mogut startovat vmeste",
    assertResult(result) {
      assert.equal(result.products?.length || 0, 0);
    },
  },
  {
    message: "model nasosa ne znayu",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 2, "must have at least two relevant options for follow-up checks");
      expectRelevantProductImages(result, "follow-up baseline shortlist");
      assert.ok(
        (session.categories.generator?.candidatePool.length || 0) >= 10,
        "follow-up checks must work from a broad generator pool",
      );
      previousShortlistIds =
        session.categories.generator?.currentShortlist.map((candidate) => candidate.item.id) || [];
    },
  },
  {
    message: "pochemu imenno eti 2?",
    assertResult(result) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0);
      expectNormalizedIncludes(
        result.reply,
        ["ne sluchaynoe ogranichenie", "otseivayu"],
        "why these two explanation",
      );
    },
  },
  {
    message: "kakoy iz nih vy by vzyali sebe?",
    assertResult(result) {
      assert.equal(result.intent, "comparison");
      assert.equal(result.products?.length || 0, 0);
      expectNormalizedIncludes(
        result.reply,
        ["ya by", "ostavil"],
        "personal pick comparison",
      );
    },
  },
  {
    message: "po cene hochu podeshevle",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 1, "budget refinement must show relevant cards");
      expectRelevantProductImages(result, "budget refinement shortlist");
      assert.equal(session.categories.generator?.lastRankingCriterion, "price");
      assert.ok(
        ["rerank_candidate_pool", "rebuild_shortlist_from_catalog"].includes(
          session.categories.generator?.shortlistStrategy || "",
        ),
        "budget follow-up must use rerank/rebuild strategy",
      );
      assert.ok(
        (session.categories.generator?.candidatePool.length || 0) >=
          (session.categories.generator?.currentShortlist.length || 0),
        "candidate pool must stay wider than current shortlist",
      );
      const currentShortlistIds =
        session.categories.generator?.currentShortlist.map((candidate) => candidate.item.id) || [];
      const shortlistChanged =
        currentShortlistIds.join("|") !== previousShortlistIds.join("|") ||
        currentShortlistIds.length > previousShortlistIds.length;
      assert.ok(shortlistChanged, "budget follow-up must change or expand shortlist from the broader candidate pool");
      expectNormalizedIncludes(
        result.reply,
        ["podeshevle", "samyy dostupnyy", "bez pereplaty"],
        "budget refinement reply",
      );
      const normalized = normalizeText(result.reply);
      assert.equal(
        normalized.includes("rabochaya nagruzka"),
        false,
        "budget refinement must not repeat the full generic recommendation intro",
      );
    },
  },
]);

await runScenario("reserve home scenario from QA doc", [
  {
    message: "nuzhen generator dlya chastnogo doma kak rezerv",
    assertResult(result, session) {
      assert.equal(result.category, "generator");
      assert.equal(result.products?.length || 0, 0);
      expectIncludes(result.reply, ["резерв", "что именно"], "reserve opener");
    },
  },
  {
    message:
      "gazovyy kotel cirkulyacionnyy nasos holodilnik osveshchenie router, inogda skvazhinnyy nasos, inogda mikrovolnovka ili chaynik",
    assertResult(result, session) {
      assert.notEqual(result.intent, "comparison", "load list with 'ili' must not be treated as comparison");
      assert.equal(result.products?.length || 0, 0);
      expectIncludes(result.reply, ["220", "автозапуск"], "reserve mandatory clarify");
    },
  },
  {
    message:
      "vse 220 v, kotel svet router i holodilnik mogut byt odnovremenno, skvazhinnyy nasos i mikrovolnovka otdelno, avtozapusk zhelatelen",
    assertResult(result, session) {
      assert.equal(result.category, "generator");
      assert.equal(result.products?.length || 0, 0, "reserve flow may ask one more narrowing question before models");
      expectIncludes(result.reply, ["под резерв"], "reserve priority question");
    },
  },
  {
    message: "vazhnee pod rezerv",
    assertResult(result, session) {
      assert.equal(result.category, "generator");
      assert.ok((result.products?.length || 0) >= 1, "reserve priority answer must show suitable models");
      expectRelevantProductImages(result, "reserve shortlist");
      expectIncludes(result.reply, ["предметно", "пусковой пик"], "reserve recommendation");
    },
  },
]);

await runScenario("unknown pump model leads to explicit assumption", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "na dachu nasos i holodilnik",
    assertResult(result) {
      assert.equal(result.products?.length || 0, 0);
      expectNormalizedIncludes(
        result.reply,
        ["nasos", "model", "moshchnost"],
        "pump clarification",
      );
    },
  },
  {
    message: "model nasosa ne znayu, vse 220, nasos i holodilnik vmeste",
    assertResult(result) {
      assert.ok((result.products?.length || 0) >= 1, "must continue after explicit unknown pump answer");
      expectRelevantProductImages(result, "unknown pump fallback shortlist");
      expectNormalizedIncludes(
        result.reply,
        ["srednemu bytovomu nasosu", "0.8 kvt"],
        "pump assumption note",
      );
    },
  },
]);

await runScenario("partial appliance details must preserve accumulated generator load", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi holodilnik i nasos",
    assertResult() {},
  },
  {
    message: "220 v",
    assertResult() {},
  },
  {
    message: "nasos 1 kvt",
    assertResult(result, session) {
      assert.equal(session.categories.generator?.criteria.pumpDetailsConfirmed, true);
      assert.ok((session.categories.generator?.criteria.estimatedPeakKw || 0) >= 3, "fridge load must stay in accumulated peak");
      assert.ok((session.categories.generator?.criteria.targetPowerKw || 0) >= 3, "generator target power must not collapse to pump-only watts");
      expectNormalizedIncludes(result.reply, ["odnovremen", "epizodich"], "simultaneous load follow-up after pump power");
      expectNormalizedExcludes(result.reply, ["chto eto za nasos"], "pump power must close pump-type clarification");
    },
  },
]);

await runScenario("short yes reply is interpreted through pending simultaneous-load question", [
  {
    message: "privet nuzhen generator",
    assertResult() {},
  },
  {
    message: "televizor",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.categories.generator?.pendingQuestionKey, "generator_mandatory");
      assert.ok(
        session.categories.generator?.pendingQuestionFacts.includes("simultaneous_load"),
        "pending question must remember that simultaneous load is still missing",
      );
    },
  },
  {
    message: "220",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.categories.generator?.pendingQuestionKey, "generator_mandatory");
      assert.deepEqual(
        session.categories.generator?.pendingQuestionFacts || [],
        ["simultaneous_load"],
        "after voltage answer only simultaneous load should remain pending",
      );
    },
  },
  {
    message: "da",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0);
      expectNormalizedIncludes(
        result.reply,
        ["odnovremennaya rabota", "kakie imenno pribory", "puskovomu piku"],
        "contextual yes follow-up",
      );
      expectNormalizedExcludes(
        result.reply,
        ["rabochaya nagruzka", "nizhe pokazyvayu podhodyashchie varianty"],
        "yes follow-up must not restart generic recommendation block",
      );
    },
  },
]);

await runScenario("pump model reply must not loop on the same mandatory question", [
  {
    message: "privet nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi",
    assertResult() {},
  },
  {
    message: "nasos holodilnik mikrovolnovka i lampochki",
    assertResult(result) {
      assert.equal(result.products?.length || 0, 0);
    },
  },
  {
    message:
      "u menya vse 220, odnovremenno budut rabotat tolko holodilnik i svet, nasos po neobhodimosti, nasos Wilo PB-088EA",
    assertResult(result, session) {
      assert.equal(session.categories.generator?.criteria.pumpDetailsConfirmed, true);
      assert.equal(session.structured.missingFacts.includes("pump_details"), false);
      expectNormalizedExcludes(result.reply, ["chto eto za nasos"], "pump model must stop repeated mandatory question");
    },
  },
  {
    message: "cirkulyacionnyy",
    assertResult(result, session) {
      assert.equal(session.categories.generator?.criteria.pumpDetailsConfirmed, true);
      assert.equal(session.structured.missingFacts.includes("pump_details"), false);
      expectNormalizedExcludes(result.reply, ["chto eto za nasos"], "pump type follow-up must not restart the same question");
    },
  },
]);

await runScenario("generator stress questions are answered as consultation", [
  {
    message: "nuzhen generator dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik svet i router",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik mogut rabotat vmeste, avtozapusk ne obyazatelen",
    assertResult() {},
  },
  {
    message: "dlya kotla obyazatelno nuzhen invertornyy",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      expectIncludes(result.reply, ["не всегда", "стабильности питания"], "boiler inverter stress");
    },
  },
  {
    message: "avr reshaet vse",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      expectIncludes(result.reply, ["AVR"], "avr stress");
    },
  },
  {
    message: "chem opasny puskovye toki",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      expectIncludes(result.reply, ["старта", "перегруз"], "startup currents stress");
    },
  },
  {
    message: "mozhno li potom dobavit avtozapusk",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      expectIncludes(result.reply, ["зависит", "конкретной модели"], "autostart stress");
    },
  },
]);

await runScenario("diesel comparison is answered practically before final shortlist", [
  {
    message: "nuzhen generator dlya doma",
    assertResult() {},
  },
  {
    message: "nasos holodilnik morozilka i svet",
    assertResult() {},
  },
  {
    message: "220 v",
    assertResult() {},
  },
  {
    message: "nasos 1.8 kvt",
    assertResult() {},
  },
  {
    message: "est li smysl pereplachivat za dizel",
    assertResult(result) {
      assert.ok(["consultation", "product_search", "comparison"].includes(result.intent));
      expectNormalizedIncludes(result.reply, ["benzin", "dizel", "rezerv"], "diesel comparison");
    },
  },
  {
    message: "sravnite benzinovyy i dizelnyy variant",
    assertResult(result) {
      assert.equal(result.intent, "comparison");
      expectNormalizedIncludes(result.reply, ["benzin", "dizel"], "fuel comparison follow-up");
    },
  },
]);

await runScenario("garage compressor scenario must not collapse into no-match loop", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya garazha",
    assertResult() {},
  },
  {
    message: "svet zaryadka instrumenta inogda kompressor",
    assertResult() {},
  },
  {
    message: "220 v",
    assertResult(result) {
      expectNormalizedExcludes(result.reply, ["ne nashel tochnogo sovpadeniya"], "garage voltage step must not go to premature no-match");
    },
  },
  {
    message: "kompressor 1.8 kvt",
    assertResult(result) {
      expectNormalizedExcludes(result.reply, ["ne nashel tochnogo sovpadeniya"], "garage compressor power must keep viable path");
    },
  },
  {
    message: "pokazhite varianty",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 1, "garage compressor flow must show options after key facts are known");
      expectRelevantProductImages(result, "garage compressor shortlist");
      assert.equal(session.structured.stage, "recommendation");
    },
  },
]);

await runScenario("avr caution works for plain compatibility wording", [
  {
    message: "nuzhen generator dlya doma",
    assertResult() {},
  },
  {
    message: "kotel tsirkulyacionnyy nasos i holodilnik",
    assertResult() {},
  },
  {
    message: "220 v, kotel baxi",
    assertResult() {},
  },
  {
    message: "podoydet li lyuboy s avr",
    assertResult(result) {
      assert.equal(result.intent, "consultation");
      expectNormalizedIncludes(result.reply, ["avr", "ne", "garanti"], "avr caution wording");
    },
  },
]);

let showVariantsReply = "";
await runScenario("full relevant pool request must not repeat the same clarify reply", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi nasos i holodilnik",
    assertResult() {},
  },
  {
    message: "220 v",
    assertResult() {},
  },
  {
    message: "nasos 1.2 kvt",
    assertResult() {},
  },
  {
    message: "pokazhite varianty",
    assertResult(result) {
      showVariantsReply = result.reply;
      assert.equal(result.products?.length || 0, 0);
    },
  },
  {
    message: "mne nuzhen ne shortlist a ves podhodyashchiy spisok",
    assertResult(result) {
      assert.notEqual(result.reply, showVariantsReply, "full-pool request must not get the same clarify template");
      expectIncludes(result.reply, ["shortlist"], "full pool clarify wording");
    },
  },
]);

await runScenario("ordinary gasoline vs inverter is explained from load logic, not forced as one model", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi nasos i holodilnik",
    assertResult() {},
  },
  {
    message: "220 v, nasos i holodilnik mogut rabotat vmeste",
    assertResult() {},
  },
  {
    message: "model nasosa ne znayu",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 2, "must already have generator options before format comparison");
      expectRelevantProductImages(result, "format comparison shortlist");
      assert.ok(
        (session.categories.generator?.candidatePool.length || 0) >= 10,
        "format comparison must be grounded in a real generator pool",
      );
    },
  },
  {
    message: "pochemu imenno obychnyy benzinovyy, a ne invertornyy?",
    assertResult(result) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0, "format comparison should explain logic instead of blindly resending cards");
      expectNormalizedIncludes(
        result.reply,
        ["ne obyazatelen sam po sebe", "nagruzke", "puskov", "obychnyy benzinovyy", "invertorn"],
        "generator format comparison",
      );
      expectNormalizedExcludes(
        result.reply,
        ["zdes predlozhil invertornye"],
        "format comparison must not claim that only inverter options were already forced",
      );
    },
  },
]);

let compareReply = "";
await runScenario("compare and choose-yourself requests must not collapse into one clarify answer", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi",
    assertResult() {},
  },
  {
    message: "nasos 1.5 kvt holodilnik i svet",
    assertResult() {},
  },
  {
    message: "220 v",
    assertResult() {},
  },
  {
    message: "sravnite deshevyy i optimalnyy",
    assertResult(result) {
      compareReply = result.reply;
      assert.ok(result.reply.trim().length > 0);
    },
  },
  {
    message: "kakoy iz nih vy by vzyali sebe",
    assertResult(result) {
      assert.notEqual(result.reply, compareReply, "choose-yourself request must not reuse compare clarify template");
      assert.ok(result.reply.trim().length > 0);
    },
  },
]);

await runScenario("explain-after-choice must describe the focused generator instead of rerunning recommendation", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi televizor i svet",
    assertResult() {},
  },
  {
    message: "220",
    assertResult() {},
  },
  {
    message: "televizor i svet vmeste",
    assertResult(result) {
      assert.ok((result.products?.length || 0) >= 2);
      expectRelevantProductImages(result, "focused-choice shortlist");
    },
  },
  {
    message: "kakoy iz nih luchshe vybrat?",
    assertResult(result, session) {
      assert.equal(result.intent, "comparison");
      assert.ok(session.categories.generator?.selectedItemId, "comparison follow-up must keep the focused item in state");
      expectNormalizedIncludes(result.reply, ["ya by", "ostavil"], "personal pick reply");
    },
  },
  {
    message: "rasskazhi",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0);
      expectNormalizedIncludes(
        result.reply,
        ["derzhu ego v fokuse", "rabochaya nagruzka", "ryadom v shortlist"],
        "focused explanation reply",
      );
      expectNormalizedExcludes(
        result.reply,
        ["nizhe pokazyvayu podhodyashchie varianty", "smotryu bez lishnego zapasa"],
        "focused explanation must not rerender the generic recommendation block",
      );
      assert.ok(session.categories.generator?.selectedItemId, "selected item must stay available for follow-up explanation");
    },
  },
]);

await runScenario("budget priority is acknowledged before recommendation", [
  {
    message: "nuzhen generator dlya dachi",
    assertResult() {},
  },
  {
    message: "holodilnik nasos svet i mikrovolnovka",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.stage, "qualification");
    },
  },
  {
    message: "hochu podeshevle",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0, "must not jump to models before mandatory generator facts");
      assert.equal(session.structured.stage, "qualification");
      expectNormalizedIncludes(
        result.reply,
        ["cenu beru kak prioritet", "220", "odnovremen"],
        "budget-before-qualification reply",
      );
    },
  },
]);

await runScenario("domestic 4.81 kW shortlist must expose cheaper safe options from the broader pool", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma",
    assertResult() {},
  },
  {
    message: "chaynik noutbuk 2 holodilnika kotel",
    assertResult() {},
  },
  {
    message: "220",
    assertResult() {},
  },
  {
    message: "holodilnik i kotel vmeste",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 4, "domestic shortlist must still show a practical comparison set");
      expectRelevantProductImages(result, "domestic 4.81 kW shortlist");
      const shortlist = session.categories.generator?.currentShortlist || [];
      const candidatePool = session.categories.generator?.candidatePool || [];
      const shortlistPrices = shortlist
        .map((candidate) => candidate.item.priceValue)
        .filter((price): price is number => price !== null);
      const cheapestPoolIds = [...candidatePool]
        .sort(
          (left, right) =>
            (left.item.priceValue ?? Number.MAX_SAFE_INTEGER) - (right.item.priceValue ?? Number.MAX_SAFE_INTEGER),
        )
        .slice(0, 6)
        .map((candidate) => candidate.item.id);
      const shortlistCheapHits = shortlist.filter((candidate) => cheapestPoolIds.includes(candidate.item.id)).length;
      const recommendedPowerKw = session.categories.generator?.criteria.recommendedPowerKw || 0;
      const hasOverbuiltOutlier = shortlist.some(
        (candidate) =>
          candidate.item.powerKw !== null &&
          recommendedPowerKw > 0 &&
          candidate.item.powerKw > Number((recommendedPowerKw + 1.4).toFixed(1)),
      );

      assert.ok(
        shortlistPrices.filter((price) => price <= 55_000).length >= 3,
        "first shortlist must keep several cheaper 5 kW-class options visible",
      );
      assert.ok(
        shortlistCheapHits >= 3,
        "first shortlist must surface multiple cheaper models from the same candidate pool",
      );
      assert.equal(
        hasOverbuiltOutlier,
        false,
        "first shortlist must not inject an obviously overbuilt reserve-like outlier when reserve was not requested",
      );
    },
  },
]);

await runScenario("pre-shortlist meta question still keeps mandatory clarification", [
  {
    message: "nuzhen generator dlya dachi",
    assertResult() {},
  },
  {
    message: "nasos 220 holodilnik 220 svet",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.stage, "qualification");
    },
  },
  {
    message: "pochemu tolko 2?",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(session.structured.stage, "qualification");
      expectIncludes(result.reply, ["одновремен"], "pre-shortlist meta reply");
    },
  },
]);

await runScenario("quiet preference is acknowledged before reserve shortlist", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "holodilnik kotel svet router",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.stage, "qualification");
    },
  },
  {
    message: "a potishe est?",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.stage, "qualification");
      expectNormalizedIncludes(
        result.reply,
        ["tishinu", "220", "avtozapusk"],
        "quiet-before-qualification reply",
      );
    },
  },
]);

await runScenario("ready-to-buy goes to deal step after recommendation", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi nasos holodilnik i 2 lampochki",
    assertResult() {},
  },
  {
    message: "vse 220, nasos i holodilnik mogut startovat vmeste",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0, "must ask about pump details before close if pump model is unknown");
      assert.equal(session.structured.stage, "qualification");
      expectNormalizedIncludes(result.reply, ["nasos", "model", "moshchnost"], "close flow pump clarification");
    },
  },
  {
    message: "model nasosa ne znayu",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 1, "must have recommended models before close");
      expectRelevantProductImages(result, "ready-to-buy shortlist");
      assert.equal(session.structured.stage, "recommendation");
    },
  },
  {
    message: "beru pervyy gotov kupit",
    assertResult(result, session) {
      assert.equal(result.intent, "contact_request");
      assert.equal(session.structured.stage, "closing_next_step");
      expectIncludes(result.reply, ["карточку", "оставить заявку"], "deal step");
    },
  },
]);

await runScenario("buy intent before shortlist must not jump into closing step", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "nasos holodilnik kotel",
    assertResult() {},
  },
  {
    message: "220 v",
    assertResult() {},
  },
  {
    message: "nasos 1.2 kvt",
    assertResult(result, session) {
      assert.equal(session.structured.stage, "qualification");
      assert.equal((result.products?.length || 0) > 0, false);
    },
  },
  {
    message: "beru optimalnyy",
    assertResult(result, session) {
      assert.notEqual(result.intent, "contact_request", "must not move to deal step before shortlist exists");
      assert.equal(session.structured.stage, "qualification");
      expectNormalizedIncludes(result.reply, ["odnovremen"], "premature buy intent must still keep missing mandatory clarification");
    },
  },
]);

await runScenario("explicit model question during qualification must answer the question instead of rerunning recommendation", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi televizor holodilnik i nasos",
    assertResult() {},
  },
  {
    message: "220",
    assertResult() {},
  },
  {
    message: "televizor holodilnik i nasos vmeste",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.stage, "qualification");
    },
  },
  {
    message: "energo mp13 eto chey generator?",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0, "explicit model fact question must not rerender recommendation cards");
      assert.equal(session.structured.stage, "qualification");
      expectNormalizedIncludes(
        result.reply,
        ["brend", "energo", "ostalos utochnit"],
        "explicit model fact reply",
      );
      expectNormalizedExcludes(
        result.reply,
        ["nizhe pokazyvayu podhodyashchie varianty", "rabochaya nagruzka", "smotryu bez lishnego zapasa"],
        "explicit model fact question must not restart recommendation block",
      );
    },
  },
]);

await runScenario("unknown load reply must switch to guided scenario clarification instead of looping the same question", [
  {
    message: "privet nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi",
    assertResult(result, session) {
      assert.equal(session.categories.generator?.pendingQuestionKey, "generator_load");
      assert.equal(session.structured.stage, "qualification");
      assert.equal(result.products?.length || 0, 0);
    },
  },
  {
    message: "ya ne znayu chto budet rabotat",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.stage, "qualification");
      expectNormalizedIncludes(
        result.reply,
        ["eto normalno", "bazovyy rezerv", "rezerv s vodoy ili otopleniem"],
        "unknown load guidance",
      );
      expectNormalizedExcludes(
        result.reply,
        ["chto imenno budet rabotat ot nego v pervuyu ochered"],
        "unknown load guidance must not repeat the same narrow question verbatim",
      );
    },
  },
]);

await runScenario("generic ready-to-buy phrase after shortlist must move to closing step", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi televizor i svet",
    assertResult() {},
  },
  {
    message: "220",
    assertResult() {},
  },
  {
    message: "televizor i svet vmeste",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 1);
      expectRelevantProductImages(result, "generic ready-to-buy shortlist");
      assert.equal(session.structured.stage, "recommendation");
    },
  },
  {
    message: "menya ustraivaet i ya gotov",
    assertResult(result, session) {
      assert.equal(result.intent, "contact_request");
      assert.equal(result.products?.length || 0, 0, "closing step should not resend shortlist cards");
      assert.equal(session.structured.stage, "closing_next_step");
      expectNormalizedIncludes(result.reply, ["otkryt kartochku", "ostavit zayavku"], "generic ready-to-buy closing");
    },
  },
]);

await runScenario("non-simultaneous follow-up must rerank the shortlist by price instead of staying in explanation-only mode", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "na dachu",
    assertResult() {},
  },
  {
    message: "holodilnik 2 noutbuka i osveshchenie",
    assertResult() {},
  },
  {
    message: "220 i vse vmeste",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 3);
      expectRelevantProductImages(result, "non-simultaneous baseline shortlist");
      assert.equal(session.structured.stage, "recommendation");
    },
  },
  {
    message: "a esli budu ne srazu vse zapuskat?",
    assertResult(result, session) {
      assert.ok(["refine_search", "pricing"].includes(result.intent));
      assert.ok((result.products?.length || 0) >= 2, "staggered-load follow-up must keep shortlist cards visible");
      expectRelevantProductImages(result, "non-simultaneous rerank shortlist");
      assert.equal(session.structured.stage, "recommendation");
      assert.equal(session.categories.generator?.lastRankingCriterion, "price");
      expectNormalizedIncludes(
        result.reply,
        ["po ocheredi", "bez lishney pereplaty", "bazovym variantom"],
        "non-simultaneous follow-up reply",
      );
    },
  },
]);

await runScenario("rare pump follow-up after price refinement must stay in consultation mode", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik skvazhinnyy nasos router i svet",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
    assertResult() {},
  },
  {
    message: "hochu podeshevle",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 2, "price refinement should still keep a shortlist");
      expectRelevantProductImages(result, "rare pump price shortlist");
      assert.equal(session.categories.generator?.lastRankingCriterion, "price");
    },
  },
  {
    message: "a esli nasos vkluchaetsya redko?",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0, "rare pump follow-up must explain the tradeoff instead of resending cards");
      assert.equal(session.structured.stage, "objection_handling");
      expectNormalizedIncludes(
        result.reply,
        ["nasos", "redko", "ne", "ubirat", "start"],
        "rare pump follow-up reply",
      );
      expectNormalizedExcludes(
        result.reply,
        ["esli po cene hochetsya podeshevle", "nizhe ostavlyayu kartochki"],
        "rare pump follow-up must not repeat the price-shortlist block",
      );
    },
  },
]);

await runScenario("explicit chosen model from shortlist must move focus to that model and closing step", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "na dachu",
    assertResult() {},
  },
  {
    message: "holodilnik 2 noutbuka i osveshchenie",
    assertResult() {},
  },
  {
    message: "220 i vse vmeste",
    assertResult(result) {
      assert.ok((result.products?.length || 0) >= 3);
    },
  },
  {
    message: "deshevle est?",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 3);
      expectRelevantProductImages(result, "explicit chosen model reranked shortlist");
      assert.equal(session.categories.generator?.lastRankingCriterion, "price");
    },
  },
  {
    message: "ya hochu gg2300",
    assertResult(result, session) {
      assert.equal(result.intent, "contact_request");
      assert.equal(result.products?.length || 0, 0, "explicit chosen model must not rerender the shortlist");
      assert.equal(session.structured.stage, "closing_next_step");
      expectNormalizedIncludes(
        result.reply,
        ["gg2300", "otkryt kartochku", "ostavit zayavku"],
        "explicit chosen model closing",
      );
      expectNormalizedExcludes(
        result.reply,
        ["sumec su2700", "peresmotrel ves pul"],
        "explicit chosen model reply must not keep defending a different shortlist leader",
      );
    },
  },
]);

await runScenario("boiler compatibility trust question after shortlist must answer honestly without rerendering cards", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik skvazhinnyy nasos router i svet",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
    assertResult() {},
  },
  {
    message: "pod rezerv",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 2, "reserve preference should produce a shortlist");
      expectRelevantProductImages(result, "boiler compatibility shortlist");
      assert.equal(session.structured.stage, "recommendation");
    },
  },
  {
    message: "ya hochu deshevle",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 2, "price rerank should keep shortlist context for later trust question");
      expectRelevantProductImages(result, "boiler compatibility price shortlist");
      assert.equal(session.categories.generator?.lastRankingCriterion, "price");
    },
  },
  {
    message: "kotel baxi bez modeli, ne sovrete?",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0, "compatibility trust question must answer, not rerender cards");
      assert.equal(session.structured.stage, "objection_handling");
      expectNormalizedIncludes(
        result.reply,
        ["bez tochnoy modeli", "polnuyu sovmestimost", "ne budu obeshchat", "kotl", "shildik"],
        "boiler compatibility trust reply",
      );
      expectNormalizedExcludes(
        result.reply,
        ["nizhe pokazyvayu podhodyashchie varianty", "esli po cene hochetsya podeshevle"],
        "compatibility trust follow-up must not repeat recommendation or price rerank blocks",
      );
    },
  },
]);

let avrMythReply = "";
await runScenario("avr myth after shortlist must answer as consultation and not poison the next shortlist step", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik skvazhinnyy nasos router i svet",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
    assertResult() {},
  },
  {
    message: "glavnoe chtoby pod rezerv bylo spokojnee",
    assertResult(result) {
      assert.ok((result.products?.length || 0) >= 2);
    },
  },
  {
    message: "potishe i bez lishney pereplaty, byudzhet do 110000",
    assertResult(result) {
      assert.ok((result.products?.length || 0) >= 2);
    },
  },
  {
    message: "pochemu ne 4 kvt? u menya po nominalam menshe",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(session.structured.stage, "objection_handling");
    },
  },
  {
    message: "AVR zhe dolzhen zakryt vopros s kotlom",
    assertResult(result, session) {
      avrMythReply = result.reply;
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0, "AVR myth follow-up must answer, not rerender cards");
      assert.equal(session.structured.stage, "objection_handling");
      expectNormalizedIncludes(
        result.reply,
        ["avr", "ne reshaet", "ne universalnaya garantiya"],
        "AVR myth objection reply",
      );
    },
  },
  {
    message: "togda dayte shortlist",
    assertResult(result, session) {
      assert.ok((result.products?.length || 0) >= 2, "after AVR objection the shortlist request must return cards again");
      expectRelevantProductImages(result, "AVR myth follow-up shortlist");
      assert.equal(session.structured.stage, "recommendation");
      assert.notEqual(result.reply, avrMythReply, "shortlist step must not repeat the AVR objection answer");
    },
  },
]);

await runScenario("noise and budget preference after reserve shortlist must rerank instead of falling into fact lookup", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik skvazhinnyy nasos router i svet",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
    assertResult() {},
  },
  {
    message: "vazhnee imenno pod rezerv",
    assertResult(result) {
      assert.ok((result.products?.length || 0) >= 2);
    },
  },
  {
    message: "sosedi blizko, poetomu shum vazhen, byudzhet do 130000",
    assertResult(result, session) {
      assert.ok(["pricing", "refine_search"].includes(result.intent));
      assert.equal(session.structured.stage, "recommendation");
      assert.ok((result.products?.length || 0) >= 2, "noise+budget preference should keep shortlist cards");
      expectRelevantProductImages(result, "noise and budget shortlist");
      expectNormalizedIncludes(
        result.reply,
        ["tishin", "byudzhet", "pereplat"],
        "noise and budget preference reply",
      );
      expectNormalizedExcludes(
        result.reply,
        ["otkrytyh podtverzhdennyh dannyh", "pasportom", "postavshchika"],
        "noise and budget preference must not fall back to a single-model fact lookup",
      );
    },
  },
]);

let noisyShowVariantsReply = "";
await runScenario("byudzhetnyy wording after shortlist must rerank by price instead of repeating quiet shortlist", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik skvazhinnyy nasos router i svet",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
    assertResult() {},
  },
  {
    message: "vazhnee imenno pod rezerv",
    assertResult() {},
  },
  {
    message: "sosedi blizko, poetomu shum vazhen, byudzhet do 130000",
    assertResult() {},
  },
  {
    message: "pokazhite 3 varianta",
    assertResult(result, session) {
      noisyShowVariantsReply = result.reply;
      assert.ok((result.products?.length || 0) >= 2);
      assert.equal(session.categories.generator?.lastRankingCriterion, "quiet");
    },
  },
  {
    message: "dayte samyy byudzhetnyy bez yavnogo riska",
    assertResult(result, session) {
      assert.ok(["pricing", "refine_search"].includes(result.intent));
      assert.equal(session.structured.stage, "recommendation");
      assert.ok((result.products?.length || 0) >= 2, "budget wording should rerank cards by price");
      expectRelevantProductImages(result, "byudzhetnyy rerank shortlist");
      assert.equal(session.categories.generator?.lastRankingCriterion, "price");
      assert.notEqual(result.reply, noisyShowVariantsReply, "budget rerank must not repeat quiet-shortlist explanation");
      expectNormalizedIncludes(result.reply, ["samyy dostupnyy", "bez pereplaty"], "budget rerank reply");
      expectNormalizedExcludes(result.reply, ["po tishine i kompaktnosti"], "budget rerank must not stay in quiet mode");
    },
  },
]);

await runScenario("tight-sizing objection without kvt must still explain power logic", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik skvazhinnyy nasos router i svet",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
    assertResult() {},
  },
  {
    message: "potishe nuzhno i byudzhet okolo 100000",
    assertResult(result) {
      assert.ok((result.products?.length || 0) >= 2);
    },
  },
  {
    message: "mne sovetovali vzat vprityk, pochemu vy ne soglasny",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0, "tight-sizing objection should explain, not rerender cards");
      assert.equal(session.structured.stage, "objection_handling");
      expectNormalizedIncludes(
        result.reply,
        ["rabochaya nagruzka", "puskovoy pik", "komfortnyy klass"],
        "tight-sizing objection reply",
      );
      expectNormalizedExcludes(
        result.reply,
        ["suzim vybor do odnoy-dvuh modeley", "po byudzhetu ili po brendu"],
        "tight-sizing objection must not fall back to a weak generic explanation",
      );
    },
  },
]);

await runScenario("boiler trust phrased through kotla must stay in honest objection-handling mode", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik skvazhinnyy nasos router i svet",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
    assertResult() {},
  },
  {
    message: "pod rezerv",
    assertResult() {},
  },
  {
    message: "a chto eshche podeshevle est",
    assertResult() {},
  },
  {
    message: "esli nasos tolko inogda, mozhno umenshit moshchnost?",
    assertResult() {},
  },
  {
    message: "bez modeli kotla ne skazhete uverenno, verno?",
    assertResult(result, session) {
      assert.equal(result.intent, "consultation");
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.stage, "objection_handling");
      expectNormalizedIncludes(
        result.reply,
        ["bez tochnoy modeli", "polnuyu sovmestimost", "ne budu obeshchat", "shildik"],
        "boiler trust kotla reply",
      );
    },
  },
]);

let closingReplyBeforeSummary = "";
await runScenario("closing summary request after choosing a model must not repeat the generic deal step", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya doma kak rezerv",
    assertResult() {},
  },
  {
    message: "kotel holodilnik skvazhinnyy nasos router i svet",
    assertResult() {},
  },
  {
    message: "vse 220, kotel i holodilnik vmeste, nasos otdelno, avtozapusk zhelatelen",
    assertResult() {},
  },
  {
    message: "pod rezerv",
    assertResult() {},
  },
  {
    message: "a chto eshche podeshevle est",
    assertResult() {},
  },
  {
    message: "beru pervyy",
    assertResult(result, session) {
      closingReplyBeforeSummary = result.reply;
      assert.equal(result.intent, "contact_request");
      assert.equal(session.structured.stage, "closing_next_step");
    },
  },
  {
    message: "sformuliruyte korotko, s chem ya pridu k menedzheru",
    assertResult(result, session) {
      assert.equal(result.intent, "contact_request");
      assert.equal(result.products?.length || 0, 0);
      assert.equal(session.structured.stage, "closing_next_step");
      assert.notEqual(result.reply, closingReplyBeforeSummary, "closing summary must not repeat the generic contact reply");
      expectNormalizedIncludes(
        result.reply,
        ["menedzheru mozhno napisat tak", "ostanovilsya na", "ssylku na kartochku"],
        "closing summary reply",
      );
      expectNormalizedExcludes(
        result.reply,
        ["ostavit zayavku", "zakazat zvonok"],
        "closing summary should summarize the deal instead of repeating the contact CTA block",
      );
    },
  },
]);

await runScenario("tentative simultaneous answer must keep generator flow in qualification", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "na dachu",
    assertResult() {},
  },
  {
    message: "holodilnik 2 noutbuka i osveshchenie",
    assertResult() {},
  },
  {
    message: "220, odnovremenno navernoe",
    assertResult(result, session) {
      assert.equal(result.products?.length || 0, 0, "tentative simultaneous answer must not jump straight to recommendation");
      assert.equal(session.structured.stage, "qualification");
      expectNormalizedIncludes(result.reply, ["odnovremenno", "utochnite"], "tentative simultaneous clarification");
    },
  },
]);

await runScenario("power-only 3 kW request must stay in discovery instead of jumping straight to products", [
  {
    message: "privet nuzhen generator 3 kvt nedorogoy",
    assertResult(result, session) {
      assert.equal(result.category, "generator");
      assert.equal(result.products?.length || 0, 0, "power-only request must not immediately render shortlist cards");
      assert.ok(["qualification", "discovery"].includes(session.structured.stage));
      expectNormalizedIncludes(
        result.reply,
        ["chto imenno budet rabotat", "dom", "stroyku"],
        "power-only generator discovery",
      );
    },
  },
]);

await runScenario("confirmation yes must move to lead capture and thanks must not resend products", [
  {
    message: "nuzhen generator",
    assertResult() {},
  },
  {
    message: "dlya dachi holodilnik svet i televizor",
    assertResult() {},
  },
  {
    message: "220",
    assertResult() {},
  },
  {
    message: "holodilnik i svet vmeste",
    assertResult(result) {
      assert.ok((result.products?.length || 0) >= 1, "must first build a shortlist before confirmation flow");
    },
  },
  {
    message: "beru pervyy",
    assertResult(result, session) {
      assert.equal(result.intent, "contact_request");
      assert.equal(result.products?.length || 0, 0, "confirmation step must stay text-only");
      assert.equal(session.structured.stage, "closing_next_step");
      expectNormalizedIncludes(result.reply, ["vse verno", "vse podhodit"], "confirmation question");
    },
  },
  {
    message: "da vse verno",
    assertResult(result, session) {
      assert.equal(result.intent, "contact_request");
      assert.equal(result.products?.length || 0, 0, "lead capture step must stay text-only");
      assert.equal(session.structured.stage, "closing_next_step");
      expectNormalizedIncludes(result.reply, ["imya", "nomer telefona", "peredam menedzheru"], "lead capture after confirmation");
    },
  },
  {
    message: "horosho spasibo",
    assertResult(result, session) {
      assert.equal(result.intent, "thanks");
      assert.equal(result.products?.length || 0, 0, "thanks after closing must not attach a new shortlist");
      assert.equal(session.structured.stage, "closing_next_step");
      expectNormalizedExcludes(
        result.reply,
        ["pokazyvayu podhodyashchie varianty", "ostavit zayavku", "kartochk"],
        "thanks after closing",
      );
    },
  },
]);

{
  const service = createChatService(null);
  const session = createSessionData();

  await service.handleMessage({ message: "nuzhen generator", session });
  await service.handleMessage({ message: "dlya doma kak rezerv", session });
  await service.handleMessage({ message: "kotel holodilnik router i svet", session });
  await service.handleMessage({ message: "vse 220, kotel i holodilnik vmeste, avtozapusk ne nuzhen", session });
  await service.handleMessage({ message: "pod rezerv", session });

  const followUp = await service.handleIdleFollowUp({ session });
  assert.ok(followUp, "idle follow-up must be available after shortlist silence");
  expectNormalizedIncludes(
    followUp.reply,
    ["kakaya iz nih", "zapas po moshchnosti"],
    "idle generator follow-up",
  );

  const repeatedFollowUp = await service.handleIdleFollowUp({ session });
  assert.equal(repeatedFollowUp, null, "idle follow-up must not repeat several times for the same silent turn");
  console.log("PASS idle follow-up after shortlist keeps context and does not spam");
}

{
  const service = createChatService(null);
  const session = createSessionData();

  await service.handleMessage({ message: "nuzhen generator", session });
  await service.handleMessage({ message: "dlya doma kak rezerv", session });
  await service.handleMessage({ message: "kotel holodilnik router i svet", session });
  await service.handleMessage({ message: "vse 220, kotel i holodilnik vmeste, avtozapusk ne nuzhen", session });
  await service.handleMessage({ message: "pod rezerv", session });

  const suppressedWhileTyping = await service.handleIdleFollowUp({ session, isUserTyping: true, minIdleMs: 45_000 });
  assert.equal(suppressedWhileTyping, null, "idle follow-up must not trigger while the buyer is typing");

  const suppressedByRecentTyping = await service.handleIdleFollowUp({ session, minIdleMs: 45_000 });
  assert.equal(suppressedByRecentTyping, null, "idle follow-up must wait after recent typing activity");

  session.lastUserActivityAt = Date.now() - 60_000;
  const lastAssistantMessage = [...session.history].reverse().find((entry) => entry.role === "assistant");
  if (lastAssistantMessage) {
    lastAssistantMessage.createdAt = Date.now() - 60_000;
  }
  const followUpAfterTypingIdle = await service.handleIdleFollowUp({ session, minIdleMs: 45_000 });
  assert.ok(followUpAfterTypingIdle, "idle follow-up must become available again after typing silence");
  expectNormalizedIncludes(
    followUpAfterTypingIdle.reply,
    ["kakaya iz nih", "zapas po moshchnosti"],
    "idle generator follow-up after typing pause",
  );
  console.log("PASS idle follow-up respects user typing activity");
}

console.log("All generator consultant QA checks passed.");
