import OpenAI from "openai";
import { estimateGeneratorLoadFromAppliances, mergeApplianceMatches, type ApplianceMatch } from "./appliances.js";
import {
  findApplianceKnowledge,
  upsertApplianceKnowledge,
  type PersistedApplianceKnowledge,
} from "./applianceKnowledge.js";
import { resolvePumpViaLiveWeb, type ApplianceTechnicalDetails } from "./applianceWebLookup.js";
import { includesAny, normalizeText, unique } from "./text.js";
import type { ApplianceItem, ChatCategory, SearchCriteria, SessionData } from "./types.js";

type ResolvedApplianceKnowledge = {
  label: string;
  brand: string | null;
  model: string | null;
  runningWatts: number | null;
  startupWatts: number | null;
  confidence: "low" | "medium" | "high";
  note?: string;
  source: "knowledge_store" | "live_web" | "llm";
  sourceUrl?: string | null;
  sourceTitle?: string | null;
  evidence?: string[];
  technicalDetails?: ApplianceTechnicalDetails;
};

type ResolveApplianceKnowledgeParams = {
  message: string;
  category: ChatCategory;
  criteria: SearchCriteria;
  session: SessionData;
  client: OpenAI | null;
};

type ApplianceKnowledgePatch = Partial<SearchCriteria>;

type ResolvableApplianceTarget = {
  sourceId: string;
  title: string;
  knowledgeDeviceType: "pump" | "appliance";
  matchDeviceType: string;
  kind: "pump" | "fridge" | "microwave" | "boiler" | "router" | "tv" | "laptop" | "kettle" | "generic";
  priority: number;
  current: ApplianceItem;
};

const PUMP_HINTS = ["nasos", "skvazhin", "pogruzh", "drenazh", "cirkulyacion", "cirkulyatsion"];
const NON_MODEL_TOKENS = new Set([
  "dlya",
  "dachi",
  "doma",
  "garazha",
  "budet",
  "rabotat",
  "holodilnik",
  "lampochki",
  "lampochka",
  "svet",
  "router",
  "kotel",
  "mikrovolnovka",
  "mikrovolnovki",
  "vmeste",
  "startovat",
  "odnovremenno",
  "vse",
  "220",
  "380",
  "model",
  "moshchnost",
]);
const MODEL_FILLER = new Set(["eto", "u", "menya", "model", "nasos", "moy", "moya", "moj", "kak", "takoy", "vot"]);
const LOW_SIGNAL_APPLIANCES = new Set(["led_lamp", "phone_usb", "router"]);

function hasGeneratorApplianceContext(criteria: SearchCriteria, session: SessionData): boolean {
  return (
    criteria.applianceItems.length > 0 ||
    criteria.applianceSummary.length > 0 ||
    session.categories.generator?.askedFieldKeys.includes("generator_mandatory") === true
  );
}

function extractModelLabel(message: string): { label: string; brand: string | null; model: string | null } | null {
  const rawTokens = (message.match(/[A-Za-zА-Яа-я0-9/-]+/g) || []).filter(Boolean);
  if (!rawTokens.length) {
    return null;
  }

  const cleaned = rawTokens.filter((token) => !MODEL_FILLER.has(normalizeText(token)));
  if (
    cleaned.length < 2 ||
    cleaned.length > 5 ||
    !cleaned.some((token) => /\d/.test(token)) ||
    cleaned.some((token) => NON_MODEL_TOKENS.has(normalizeText(token)))
  ) {
    return null;
  }

  const brandToken = cleaned.find((token) => /[A-Za-zА-Яа-я]/.test(token)) || null;
  if (!brandToken) {
    return null;
  }

  const brandIndex = cleaned.indexOf(brandToken);
  const modelTokens = cleaned.slice(brandIndex + 1);
  if (!modelTokens.length) {
    return null;
  }

  const label = [brandToken, ...modelTokens].join(" ").trim();
  if (!/\d/.test(label)) {
    return null;
  }

  return {
    label,
    brand: brandToken,
    model: modelTokens.join(" ").trim() || null,
  };
}

function isLikelyModelReply(message: string): boolean {
  const normalized = normalizeText(message);
  const tokens = normalized.split(" ").filter(Boolean);

  return (
    tokens.length >= 2 &&
    tokens.length <= 5 &&
    !tokens.some((token) => NON_MODEL_TOKENS.has(token)) &&
    (/[a-zа-я]+\s+[a-zа-я-]*\s*\d[a-zа-я0-9/-]*/i.test(message) ||
      /[a-zа-я]+\d+[a-zа-я0-9/-]*/i.test(message))
  );
}

function classifyApplianceTarget(item: ApplianceItem): ResolvableApplianceTarget | null {
  const id = item.id || "";
  const normalizedTitle = normalizeText(item.title);

  if (id.startsWith("pump_model") || item.brand || item.model) {
    return null;
  }

  if (item.deviceType === "pump" || includesAny(normalizedTitle, ["nasos", "skvazhin", "drenazh", "cirkulyacion"])) {
    return {
      sourceId: id || "pump",
      title: "насос",
      knowledgeDeviceType: "pump",
      matchDeviceType: "pump",
      kind: "pump",
      priority: 100,
      current: item,
    };
  }

  if (id === "fridge" || normalizedTitle.includes("holodil")) {
    return {
      sourceId: "fridge",
      title: "холодильник",
      knowledgeDeviceType: "appliance",
      matchDeviceType: "fridge",
      kind: "fridge",
      priority: 90,
      current: item,
    };
  }

  if (id === "microwave" || normalizedTitle.includes("mikrovol")) {
    return {
      sourceId: "microwave",
      title: "микроволновка",
      knowledgeDeviceType: "appliance",
      matchDeviceType: "microwave",
      kind: "microwave",
      priority: 78,
      current: item,
    };
  }

  if (id === "boiler" || normalizedTitle.includes("kotel")) {
    return {
      sourceId: "boiler",
      title: "котел",
      knowledgeDeviceType: "appliance",
      matchDeviceType: "boiler",
      kind: "boiler",
      priority: 76,
      current: item,
    };
  }

  if (id === "kettle" || normalizedTitle.includes("chainik")) {
    return {
      sourceId: "kettle",
      title: "чайник",
      knowledgeDeviceType: "appliance",
      matchDeviceType: "kettle",
      kind: "kettle",
      priority: 72,
      current: item,
    };
  }

  if (id === "tv" || normalizedTitle.includes("televiz")) {
    return {
      sourceId: "tv",
      title: "телевизор",
      knowledgeDeviceType: "appliance",
      matchDeviceType: "tv",
      kind: "tv",
      priority: 60,
      current: item,
    };
  }

  if (id === "laptop" || normalizedTitle.includes("noutbuk")) {
    return {
      sourceId: "laptop",
      title: "ноутбук",
      knowledgeDeviceType: "appliance",
      matchDeviceType: "laptop",
      kind: "laptop",
      priority: 52,
      current: item,
    };
  }

  if (id === "router" || normalizedTitle.includes("router")) {
    return {
      sourceId: "router",
      title: "роутер",
      knowledgeDeviceType: "appliance",
      matchDeviceType: "router",
      kind: "router",
      priority: 48,
      current: item,
    };
  }

  if (LOW_SIGNAL_APPLIANCES.has(id)) {
    return null;
  }

  return {
    sourceId: id || normalizeText(item.title),
    title: item.title || "прибор",
    knowledgeDeviceType: "appliance",
    matchDeviceType: item.deviceType || id || "appliance",
    kind: "generic",
    priority: 40,
    current: item,
  };
}

function pickResolvableApplianceTarget(criteria: SearchCriteria): ResolvableApplianceTarget | null {
  const targets = unique(
    criteria.applianceItems
      .map((item) => classifyApplianceTarget(item))
      .filter(Boolean) as ResolvableApplianceTarget[],
  ).sort((left, right) => right.priority - left.priority);

  const unresolvedPump =
    criteria.pumpDetailsConfirmed !== true ? targets.find((target) => target.kind === "pump") || null : null;

  if (unresolvedPump) {
    return unresolvedPump;
  }

  const majorTargets = targets.filter((target) => !LOW_SIGNAL_APPLIANCES.has(target.sourceId) && target.priority >= 70);
  if (majorTargets.length === 1) {
    return majorTargets[0]!;
  }

  if (majorTargets.length === 0 && targets.length === 1) {
    return targets[0]!;
  }

  return null;
}

function shouldResolveApplianceModel(
  message: string,
  category: ChatCategory,
  criteria: SearchCriteria,
  session: SessionData,
): boolean {
  if (category !== "generator" || !hasGeneratorApplianceContext(criteria, session)) {
    return false;
  }

  if (!isLikelyModelReply(message)) {
    return false;
  }

  return pickResolvableApplianceTarget(criteria) !== null;
}

export function isApplianceModelReply(
  message: string,
  category: ChatCategory,
  criteria: SearchCriteria,
  session: SessionData,
): boolean {
  return shouldResolveApplianceModel(message, category, criteria, session) && extractModelLabel(message) !== null;
}

function safeNumber(value: unknown): number | null {
  const numeric = typeof value === "number" ? value : typeof value === "string" ? Number(value.replace(",", ".")) : NaN;
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : null;
}

function tryParseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const direct = tryParseJson(trimmed);
  if (direct) {
    return direct;
  }

  const match = trimmed.match(/\{[\s\S]*\}/);
  return match ? tryParseJson(match[0]) : null;
}

function technicalDetailsToPrompt(details?: ApplianceTechnicalDetails): string {
  if (!details) {
    return "нет";
  }

  const parts = [
    details.voltageV ? `напряжение ${details.voltageV} В` : null,
    details.flowRateLph ? `производительность ${details.flowRateLph} л/ч` : null,
    details.headMeters ? `напор ${details.headMeters} м` : null,
    details.suctionDepthM ? `глубина всасывания ${details.suctionDepthM} м` : null,
    details.pressureBar ? `давление ${details.pressureBar} бар` : null,
    details.weightKg ? `вес ${details.weightKg} кг` : null,
  ].filter(Boolean);

  return parts.length ? parts.join(", ") : "нет";
}

async function resolveApplianceWithLlm(
  client: OpenAI,
  descriptor: { label: string; brand: string | null; model: string | null },
  target: ResolvableApplianceTarget,
  criteria: SearchCriteria,
  session: SessionData,
  failedLookupNote: string | null,
): Promise<ResolvedApplianceKnowledge | null> {
  const dialogueContext = session.history
    .slice(-6)
    .map((message) => `${message.role === "user" ? "Клиент" : "Консультант"}: ${message.content}`)
    .join("\n");

  const response = await client.responses.create({
    model: "gpt-5.4-mini",
    input: [
      {
        role: "system",
        content: [
          "Ты помогаешь подобрать генератор и должен оценить электропотребление конкретного прибора по модели.",
          `Текущий прибор в контексте: ${target.title}.`,
          "Если точную модель надежно не удается подтвердить, не выдумывай цифры.",
          "Верни только JSON без комментариев.",
          'Формат JSON: {"label":string,"brand":string|null,"model":string|null,"runningWatts":number|null,"startupWatts":number|null,"confidence":"low"|"medium"|"high","note":string}.',
          "runningWatts — рабочее потребление прибора для расчета генератора.",
          "startupWatts — кратковременный стартовый пик. Для резистивной нагрузки он может быть равен runningWatts.",
          'Если модель не удается подтвердить, поставь runningWatts=null, startupWatts=null, confidence="low" и коротко объясни в note, что точная характеристика не подтверждена.',
          `Контекст нагрузки: ${criteria.applianceSummary.join(", ") || "нет"}.`,
          `Короткая история диалога:\n${dialogueContext || "нет"}`,
          `Что уже удалось или не удалось проверить внешне: ${failedLookupNote || "внешней проверки по этой модели пока нет"}.`,
        ].join("\n\n"),
      },
      {
        role: "user",
        content: `${target.title}: ${descriptor.label}`,
      },
    ],
  });

  const payload = extractJsonObject(response.output_text || "");
  if (!payload) {
    return null;
  }

  const confidence = payload.confidence;
  if (confidence !== "low" && confidence !== "medium" && confidence !== "high") {
    return null;
  }

  return {
    label: String(payload.label || descriptor.label),
    brand: (payload.brand as string | null) ?? descriptor.brand,
    model: (payload.model as string | null) ?? descriptor.model,
    runningWatts: safeNumber(payload.runningWatts),
    startupWatts: safeNumber(payload.startupWatts),
    confidence,
    note: typeof payload.note === "string" ? payload.note.trim() : undefined,
    source: "llm",
  };
}

function createApplianceMatch(target: ResolvableApplianceTarget, knowledge: ResolvedApplianceKnowledge): ApplianceMatch | null {
  if (knowledge.runningWatts === null || knowledge.startupWatts === null) {
    return null;
  }

  return {
    id: target.sourceId,
    title: target.title,
    quantity: 1,
    runningWatts: knowledge.runningWatts,
    startupWatts: knowledge.startupWatts,
    assumed: knowledge.source === "llm",
    note: knowledge.note,
    deviceType: target.matchDeviceType,
    brand: knowledge.brand,
    model: knowledge.model,
    source: knowledge.source,
    originalLabel: knowledge.label,
  };
}

function buildKnowledgeNote(
  target: ResolvableApplianceTarget,
  knowledge: ResolvedApplianceKnowledge,
  sourceLabel: "сохранённым данным" | "живому источнику" | "LLM-lookup",
): string {
  if (knowledge.runningWatts === null || knowledge.startupWatts === null) {
    return `По модели ${target.title} ${knowledge.label} точную мощность сейчас надежно не подтвердил, поэтому не буду выдавать недостоверные цифры и держу расчет по осторожному среднему сценарию.`;
  }

  const sourceTail =
    knowledge.sourceUrl && sourceLabel === "живому источнику"
      ? ` Источник: ${knowledge.sourceUrl}.`
      : "";

  const technicalTail =
    knowledge.technicalDetails && sourceLabel === "живому источнику"
      ? ` Дополнительно зафиксировал: ${technicalDetailsToPrompt(knowledge.technicalDetails)}.`
      : "";

  return `По ${target.title} ${knowledge.label} ориентируюсь по ${sourceLabel}: рабочая мощность около ${knowledge.runningWatts} Вт, пусковой пик около ${knowledge.startupWatts} Вт.${technicalTail}${sourceTail}`;
}

function buildCriteriaPatchFromKnowledge(
  criteria: SearchCriteria,
  target: ResolvableApplianceTarget,
  knowledge: ResolvedApplianceKnowledge,
  sourceLabel: "сохранённым данным" | "живому источнику" | "LLM-lookup",
): ApplianceKnowledgePatch {
  const currentAppliances = criteria.applianceItems.length ? criteria.applianceItems : [];
  const resolvedAppliance = createApplianceMatch(target, knowledge);
  const nextAppliances = resolvedAppliance ? mergeApplianceMatches(currentAppliances, [resolvedAppliance]) : currentAppliances;
  const loadEstimate =
    nextAppliances.length > 0
      ? estimateGeneratorLoadFromAppliances(nextAppliances, {
          needsUsbOutput: criteria.needsUsbOutput === true,
          householdScenario: true,
          staggeredHeavyLoads: criteria.simultaneousLoadConfirmed === false,
        })
      : null;
  const note = buildKnowledgeNote(target, knowledge, sourceLabel);

  return {
    applianceItems: loadEstimate?.appliances || nextAppliances,
    applianceSummary: loadEstimate?.summary || criteria.applianceSummary,
    applianceKnowledgeNotes: unique([...(criteria.applianceKnowledgeNotes || []), note]),
    estimatedRunningKw: loadEstimate ? Number((loadEstimate.totalRunningWatts / 1000).toFixed(2)) : criteria.estimatedRunningKw,
    estimatedPeakKw: loadEstimate ? Number((loadEstimate.totalPeakWatts / 1000).toFixed(2)) : criteria.estimatedPeakKw,
    recommendedPowerKw: loadEstimate?.recommendedComfortKw ?? criteria.recommendedPowerKw,
    targetPowerKw: loadEstimate?.recommendedComfortKw ?? criteria.targetPowerKw,
    minPowerKw: loadEstimate?.recommendedMinKw ?? criteria.minPowerKw,
    maxPowerKw:
      loadEstimate?.recommendedComfortKw !== undefined && loadEstimate?.recommendedComfortKw !== null
        ? Number(
            (
              loadEstimate.recommendedComfortKw <= 3.5
                ? loadEstimate.recommendedComfortKw + 1.2
                : loadEstimate.recommendedComfortKw + 2
            ).toFixed(1),
          )
        : criteria.maxPowerKw,
    pumpDetailsConfirmed: target.kind === "pump" ? true : criteria.pumpDetailsConfirmed,
  };
}

function mapPersistedKnowledge(entry: PersistedApplianceKnowledge): ResolvedApplianceKnowledge {
  return {
    label: entry.label,
    brand: entry.brand,
    model: entry.model,
    runningWatts: entry.runningWatts,
    startupWatts: entry.startupWatts,
    confidence: entry.confidence,
    note: entry.note,
    source: "knowledge_store",
    sourceUrl: entry.sourceUrl ?? null,
    sourceTitle: entry.sourceTitle ?? null,
    evidence: entry.evidence,
    technicalDetails: entry.technicalDetails,
  };
}

async function persistResolvedKnowledge(
  descriptor: { label: string; brand: string | null; model: string | null },
  target: ResolvableApplianceTarget,
  knowledge: ResolvedApplianceKnowledge,
): Promise<void> {
  if (
    knowledge.source !== "live_web" ||
    knowledge.runningWatts === null ||
    knowledge.startupWatts === null ||
    knowledge.confidence === "low"
  ) {
    return;
  }

  await upsertApplianceKnowledge({
    deviceType: target.knowledgeDeviceType,
    label: knowledge.label,
    brand: knowledge.brand,
    model: knowledge.model,
    aliases: [descriptor.label, `${descriptor.brand || ""} ${descriptor.model || ""}`.trim(), target.title],
    runningWatts: knowledge.runningWatts,
    startupWatts: knowledge.startupWatts,
    confidence: knowledge.confidence,
    source: "live_web",
    note: knowledge.note,
    sourceUrl: knowledge.sourceUrl ?? null,
    sourceTitle: knowledge.sourceTitle ?? null,
    evidence: knowledge.evidence,
    technicalDetails: knowledge.technicalDetails,
  });
}

function buildNoLookupNote(target: ResolvableApplianceTarget, descriptor: { label: string }): string {
  return `Модель ${target.title} ${descriptor.label} вы назвали, но надежно подтвердить ее характеристики автоматикой сейчас не удалось. Чтобы не выдумывать мощность, пока держу расчет по осторожному среднему сценарию для этого прибора.`;
}

export async function resolveApplianceKnowledgePatch({
  message,
  category,
  criteria,
  session,
  client,
}: ResolveApplianceKnowledgeParams): Promise<ApplianceKnowledgePatch | null> {
  if (!shouldResolveApplianceModel(message, category, criteria, session)) {
    return null;
  }

  const descriptor = extractModelLabel(message);
  const target = pickResolvableApplianceTarget(criteria);
  if (!descriptor || !target) {
    return null;
  }

  const localHit = await findApplianceKnowledge(descriptor.label, target.knowledgeDeviceType);
  if (localHit) {
    return buildCriteriaPatchFromKnowledge(criteria, target, mapPersistedKnowledge(localHit), "сохранённым данным");
  }

  if (target.kind === "pump") {
    const liveKnowledge = await resolvePumpViaLiveWeb(descriptor);
    if (
      liveKnowledge &&
      liveKnowledge.runningWatts !== null &&
      liveKnowledge.startupWatts !== null &&
      liveKnowledge.confidence !== "low"
    ) {
      await persistResolvedKnowledge(descriptor, target, liveKnowledge);
      return buildCriteriaPatchFromKnowledge(criteria, target, liveKnowledge, "живому источнику");
    }
  }

  if (!client) {
    return {
      applianceKnowledgeNotes: unique([...(criteria.applianceKnowledgeNotes || []), buildNoLookupNote(target, descriptor)]),
      pumpDetailsConfirmed: target.kind === "pump" ? true : criteria.pumpDetailsConfirmed,
    };
  }

  try {
    const llmKnowledge = await resolveApplianceWithLlm(
      client,
      descriptor,
      target,
      criteria,
      session,
      target.kind === "pump" ? "Живой поиск по насосу ничего надежного не подтвердил." : null,
    );

    if (!llmKnowledge) {
      return null;
    }

    await persistResolvedKnowledge(descriptor, target, llmKnowledge);
    return buildCriteriaPatchFromKnowledge(criteria, target, llmKnowledge, "LLM-lookup");
  } catch (error) {
    console.error("Appliance knowledge resolution failed:", error);
    return {
      applianceKnowledgeNotes: unique([...(criteria.applianceKnowledgeNotes || []), buildNoLookupNote(target, descriptor)]),
      pumpDetailsConfirmed: target.kind === "pump" ? true : criteria.pumpDetailsConfirmed,
    };
  }
}
