import type OpenAI from "openai";
import type { CatalogStore } from "./catalog.js";
import { getPersistedKnowledge, updatePersistedKnowledge, type PersistedProductKnowledge } from "./knowledgeStore.js";
import { fetchProductPageSnapshot, type ProductPageSnapshot } from "./productPage.js";
import { findItemById, resolveReferencedCatalogItem } from "./references.js";
import type { CatalogItem, ChatCategory, SessionData, VerifiedSource } from "./types.js";
import { includesAny, normalizeText, toPrettyPrice } from "./text.js";

type ProductFactKind =
  | "fuel_consumption"
  | "fuel_grade"
  | "fuel_type"
  | "tank_volume"
  | "starter"
  | "noise"
  | "weight"
  | "price"
  | "power"
  | "phases"
  | "brand"
  | "inverter"
  | "avr"
  | "portable"
  | "reversible"
  | "execution"
  | "cutter_type"
  | "plate_type"
  | "blade"
  | "rebar_capacity"
  | "url";

type FactContext = {
  message: string;
  category: ChatCategory;
  session: SessionData;
  store: CatalogStore;
  client: OpenAI | null;
};

type FactValue = string | number | boolean | null;

type SiteFactResolution = {
  key: string;
  value: FactValue;
  reply: string;
  source: VerifiedSource;
  sourceUrl: string;
};

type LlmEstimate = {
  reply: string;
};

export type CatalogFactResolution = {
  reply: string;
  itemId: string;
};

function detectFactKind(normalized: string): ProductFactKind | null {
  if (includesAny(normalized, ["pochemu", "zachem", "predlagaesh", "predlozhil"])) {
    return null;
  }

  if (includesAny(normalized, [
    "kakoj rashod",
    "kakoy rashod",
    "kakiy rashod",
    "rashod u",
    "rashod generatora",
    "rashod topliva",
    "skolko potrebl",
    "skolko benzin",
    "skolko benzina",
    "skolko topliva",
    "l ch",
    "v chas",
    "na skolko hvataet",
  ])) {
    return "fuel_consumption";
  }
  if (includesAny(normalized, ["obem baka", "bak topliva", "toplivnyy bak"])) return "tank_volume";
  if (includesAny(normalized, ["starter", "elektrostarter", "tip zapuska", "ruchnoy start"])) return "starter";
  if (includesAny(normalized, ["uroven shuma", "shum"]) || /\bdb\b/.test(normalized)) return "noise";
  if (includesAny(normalized, ["ssylk", "url", "kartochk", "gde posmotret", "dai ssylku"])) return "url";
  if (includesAny(normalized, ["kakom benzin", "ai 92", "ai92", "ai 95", "ai95", "marka benzina", "oktan"])) return "fuel_grade";
  if (includesAny(normalized, ["toplivo", "benzinov", "dizeln", "gazov", "akkumulyator", "elektr"])) return "fuel_type";
  if (includesAny(normalized, ["ves", "vesit", "massa"])) return "weight";
  if (includesAny(normalized, ["cena", "skolko stoit", "stoimost", "po chem"])) return "price";
  if (includesAny(normalized, ["moshchnost", "skolko kvt", "na skolko kvt"])) return "power";
  if (includesAny(normalized, ["faz", "skolko faz", "kakoe napryazhenie", "odnofaz", "trehfaz"])) return "phases";
  if (
    includesAny(normalized, [
      "kakoy brend",
      "kakaya marka",
      "proizvoditel",
      "kto proizvoditel",
      "eto chey",
      "chey generator",
      "chey eto",
      "chego brenda",
      "chya marka",
    ])
  ) {
    return "brand";
  }
  if (includesAny(normalized, ["invertor", "inverter"])) return "inverter";
  if (normalized.includes("avr")) return "avr";
  if (includesAny(normalized, ["perenos", "mobiln", "portativ", "transportirov"])) return "portable";
  if (includesAny(normalized, ["revers", "reversiv", "pryamohod"])) return "reversible";
  if (includesAny(normalized, ["kozhuh", "konteyner", "ispolneni", "otkryt"])) return "execution";
  if (includesAny(normalized, ["benzorez ili shvonarez", "ruchnoy ili napolnyy", "tip rezchika"])) return "cutter_type";
  if (includesAny(normalized, ["tip plity", "kakaya eto plita"])) return "plate_type";
  if (includesAny(normalized, ["diametr diska", "kakoy disk"])) return "blade";
  if (includesAny(normalized, ["armatur", "diametr armatur", "do kakogo diametra"])) return "rebar_capacity";
  return null;
}

function looksLikeNoisePreferenceRefinement(normalized: string): boolean {
  return includesAny(normalized, [
    "potishe",
    "tishe",
    "ne shumn",
    "shumnyy ne hochu",
    "shum vazhen",
    "sosedi",
    "kompakt",
    "byudzhet",
    "deshevle",
    "podeshevle",
    "byudzhetn",
  ]);
}

function looksLikeAvrConsultation(normalized: string): boolean {
  return includesAny(normalized, [
    "reshaet",
    "reshaet vse",
    "sam po sebe",
    "ne hvatit",
    "hvatit",
    "dostatochno",
    "zakryt vopros",
    "lyuboy",
    "podoydet",
  ]);
}

function looksLikeInverterConsultation(normalized: string): boolean {
  return (
    includesAny(normalized, [
      "tolko invert",
      "obyazatelno invert",
      "nuzhen invert",
      "nuzhen li invert",
      "kogda invert",
      "kotel",
      "podoydet",
      "sovmestim",
    ]) ||
    /kotel|kotla|kotlu|kotle|kotlom|kotlov/.test(normalized)
  );
}

function findSpecValue(snapshot: ProductPageSnapshot, labelNeedles: string[]): string | null {
  for (const spec of snapshot.specs) {
    const label = normalizeText(spec.label);
    if (labelNeedles.some((needle) => label.includes(needle))) {
      return spec.value;
    }
  }

  return null;
}

function parseNumber(value?: string | null): number | null {
  if (!value) return null;
  const match = value.match(/(\d+(?:[.,]\d+)?)/);
  if (!match) return null;
  const parsed = Number(match[1]!.replace(",", "."));
  return Number.isFinite(parsed) ? parsed : null;
}

function parsePhase(value?: string | null): number | null {
  const normalized = normalizeText(value);
  if (!normalized) return null;
  if (includesAny(normalized, ["380", "trehfaz", "3 faz"])) return 3;
  if (includesAny(normalized, ["220", "odnofaz", "1 faz"])) return 1;
  return null;
}

function extractWarrantyText(item: CatalogItem): string | null {
  for (const spec of item.rawSpecs || []) {
    if (includesAny(normalizeText(spec.label), ["garanti"])) {
      return spec.value.trim();
    }
  }

  const normalized = normalizeText(item.searchableText || "");
  const match = normalized.match(/garanti\w*(?: proizvoditelya)?\s+(\d+)\s*(mesyac\w*|god\w*|let)/);
  if (!match) {
    return null;
  }

  const [, amount, unitRaw] = match;
  const unit = unitRaw.startsWith("god") || unitRaw.startsWith("let") ? "г." : "мес.";
  return `${amount} ${unit}`;
}

function humanFuel(value: string | null): string | null {
  if (!value) return null;
  const normalized = normalizeText(value);
  if (normalized.includes("benzin")) return "бензине";
  if (normalized.includes("dizel")) return "дизеле";
  if (normalized.includes("gaz")) return "газе";
  if (normalized.includes("elektr")) return "электричестве";
  if (normalized.includes("akkumulyator")) return "аккумуляторе";
  return value;
}

function getPersistedFactValue(
  persisted: PersistedProductKnowledge | null,
  key: string,
): { value: FactValue; source: VerifiedSource; sourceUrl: string | null } | null {
  const factValue = persisted?.facts?.[key];
  const source = persisted?.factSources?.[key];
  if (factValue === undefined || !source) {
    return null;
  }

  return {
    value: factValue,
    source: source.source,
    sourceUrl: source.sourceUrl,
  };
}

function buildPersistedReply(item: CatalogItem, kind: ProductFactKind, persisted: PersistedProductKnowledge | null): string | null {
  const byKind: Record<ProductFactKind, string> = {
    fuel_consumption: "fuelConsumptionLph",
    fuel_grade: "fuelGrade",
    fuel_type: "fuelType",
    tank_volume: "tankVolumeL",
    starter: "starterType",
    noise: "noiseLevelDb",
    weight: "weightKg",
    price: "priceText",
    power: "powerKw",
    phases: "phases",
    brand: "brand",
    inverter: "inverter",
    avr: "avr",
    portable: "portable",
    reversible: "reversible",
    execution: "execution",
    cutter_type: "cutterType",
    plate_type: "plateType",
    blade: "bladeSizeInch",
    rebar_capacity: "rebarCapacityMm",
    url: "url",
  };

  const fact = getPersistedFactValue(persisted, byKind[kind]);
  if (!fact) return null;

  const prefix = fact.source === "website_verified" || fact.source === "catalog_verified"
    ? "По ранее проверенным данным"
    : "По подтвержденным данным";

  switch (kind) {
    case "fuel_consumption":
      return typeof fact.value === "number"
        ? `${prefix} у ${item.name} расход топлива около ${fact.value} л/ч.`
        : null;
    case "tank_volume":
      return typeof fact.value === "number"
        ? `${prefix} у ${item.name} бак около ${fact.value} л.`
        : null;
    case "starter":
      return typeof fact.value === "string"
        ? `${prefix} у ${item.name} тип запуска: ${fact.value}.`
        : null;
    case "noise":
      return typeof fact.value === "number"
        ? `${prefix} уровень шума у ${item.name} около ${fact.value} дБ.`
        : null;
    case "price":
      return typeof fact.value === "string"
        ? `${prefix} ${item.name} сейчас указан по цене ${fact.value}.`
        : null;
    case "power":
      return typeof fact.value === "number"
        ? `${prefix} мощность ${item.name} около ${fact.value} кВт.`
        : null;
    default:
      return null;
  }
}

function buildLocalVerifiedReply(item: CatalogItem, kind: ProductFactKind): SiteFactResolution | null {
  const attrs = item.structuredAttributes;

  switch (kind) {
    case "fuel_consumption":
      return typeof attrs.fuelConsumptionLph === "number"
        ? {
            key: "fuelConsumptionLph",
            value: attrs.fuelConsumptionLph,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `По карточке ${item.name} расход топлива около ${attrs.fuelConsumptionLph} л/ч.`,
          }
        : null;
    case "tank_volume":
      return typeof attrs.tankVolumeL === "number"
        ? {
            key: "tankVolumeL",
            value: attrs.tankVolumeL,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `По карточке ${item.name} объем бака около ${attrs.tankVolumeL} л.`,
          }
        : null;
    case "starter":
      return attrs.starterType
        ? {
            key: "starterType",
            value: attrs.starterType,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `По карточке ${item.name} тип запуска: ${attrs.starterType}.`,
          }
        : null;
    case "noise":
      return typeof attrs.noiseLevelDb === "number"
        ? {
            key: "noiseLevelDb",
            value: attrs.noiseLevelDb,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `По карточке ${item.name} уровень шума около ${attrs.noiseLevelDb} дБ.`,
          }
        : null;
    case "fuel_type":
      return item.fuel
        ? {
            key: "fuelType",
            value: item.fuel,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `По карточке ${item.name} работает на ${humanFuel(item.fuel)}.`,
          }
        : null;
    case "weight":
      return item.weightKg !== null
        ? {
            key: "weightKg",
            value: item.weightKg,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `По карточке ${item.name} масса около ${item.weightKg} кг.`,
          }
        : null;
    case "price": {
      const price = toPrettyPrice(item.priceValue, item.priceText);
      return price
        ? {
            key: "priceText",
            value: price,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `Сейчас ${item.name} на сайте указан по цене ${price}.`,
          }
        : null;
    }
    case "power":
      return item.powerKw !== null
        ? {
            key: "powerKw",
            value: item.powerKw,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `По карточке ${item.name} мощность около ${item.powerKw} кВт.`,
          }
        : null;
    case "phases":
      return item.phases !== null
        ? {
            key: "phases",
            value: item.phases,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `По карточке ${item.name} это ${item.phases === 3 ? "трехфазная" : "однофазная"} модель.`,
          }
        : null;
    case "brand":
      return item.brand
        ? {
            key: "brand",
            value: item.brand,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `${item.name} — бренд ${item.brand}.`,
          }
        : null;
    case "inverter":
      return {
        key: "inverter",
        value: item.inverter,
        source: "catalog_verified",
        sourceUrl: item.sourceUrl,
        reply: item.inverter ? `${item.name} — инверторная модель.` : `${item.name} не отмечена как инверторная модель.`,
      };
    case "avr":
      return {
        key: "avr",
        value: item.avr,
        source: "catalog_verified",
        sourceUrl: item.sourceUrl,
        reply: item.avr ? `У ${item.name} указано наличие AVR.` : `У ${item.name} наличие AVR в карточке не указано.`,
      };
    case "portable":
      return {
        key: "portable",
        value: item.portable,
        source: "catalog_verified",
        sourceUrl: item.sourceUrl,
        reply: item.portable ? `${item.name} отмечена как переносная модель.` : `${item.name} не отмечена как переносная модель.`,
      };
    case "reversible":
      return {
        key: "reversible",
        value: item.reversible,
        source: "catalog_verified",
        sourceUrl: item.sourceUrl,
        reply: item.reversible ? `${item.name} — реверсивная модель.` : `${item.name} — не реверсивная модель.`,
      };
    case "execution": {
      const execution = item.inContainer ? "container" : item.inCanopy ? "canopy" : "open";
      return {
        key: "execution",
        value: execution,
        source: "catalog_verified",
        sourceUrl: item.sourceUrl,
        reply:
          execution === "container"
            ? `${item.name} идет в контейнерном исполнении.`
            : execution === "canopy"
              ? `${item.name} идет в кожухе.`
              : `${item.name} идет в открытом исполнении.`,
      };
    }
    case "cutter_type":
      return item.isHandheldCutter
        ? {
            key: "cutterType",
            value: "handheld",
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `${item.name} — ручной бензорез.`,
          }
        : item.isFloorCutter
          ? {
              key: "cutterType",
              value: "floor",
              source: "catalog_verified",
              sourceUrl: item.sourceUrl,
              reply: `${item.name} — швонарезчик.`,
            }
          : null;
    case "plate_type":
      return item.reversible
        ? {
            key: "plateType",
            value: "reversible",
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `${item.name} — реверсивная виброплита.`,
          }
        : item.isStraightPlate
          ? {
              key: "plateType",
              value: "forward",
              source: "catalog_verified",
              sourceUrl: item.sourceUrl,
              reply: `${item.name} — прямоходная виброплита.`,
            }
          : null;
    case "blade":
      return item.bladeSizeInch !== null
        ? {
            key: "bladeSizeInch",
            value: item.bladeSizeInch,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `Для ${item.name} указан диск ${item.bladeSizeInch}".`,
          }
        : null;
    case "rebar_capacity":
      return item.rebarCapacityMm !== null
        ? {
            key: "rebarCapacityMm",
            value: item.rebarCapacityMm,
            source: "catalog_verified",
            sourceUrl: item.sourceUrl,
            reply: `${item.name} рассчитан примерно на арматуру до ${item.rebarCapacityMm} мм.`,
          }
        : null;
    case "url":
      return {
        key: "url",
        value: item.url,
        source: "catalog_verified",
        sourceUrl: item.sourceUrl,
        reply: `Карточка ${item.name}: ${item.url}`,
      };
    default:
      return null;
  }
}

function buildFactFromSnapshot(item: CatalogItem, kind: ProductFactKind, snapshot: ProductPageSnapshot): SiteFactResolution | null {
  switch (kind) {
    case "fuel_consumption": {
      const value = parseNumber(findSpecValue(snapshot, ["rashod topliva", "rashod, l ch", "rashod l ch"]));
      return value !== null
        ? {
            key: "fuelConsumptionLph",
            value,
            source: "website_verified",
            sourceUrl: item.url,
            reply: `Я проверил карточку ${item.name} на сайте: расход топлива около ${value} л/ч.`,
          }
        : null;
    }
    case "tank_volume": {
      const value = parseNumber(findSpecValue(snapshot, ["obem baka", "toplivnyy bak", "bak topliva"]));
      return value !== null
        ? {
            key: "tankVolumeL",
            value,
            source: "website_verified",
            sourceUrl: item.url,
            reply: `Я проверил карточку ${item.name} на сайте: объем бака около ${value} л.`,
          }
        : null;
    }
    case "starter": {
      const value = findSpecValue(snapshot, ["starter", "tip zapuska"]);
      return value
        ? {
            key: "starterType",
            value,
            source: "website_verified",
            sourceUrl: item.url,
            reply: `Я проверил карточку ${item.name} на сайте: тип запуска — ${value}.`,
          }
        : null;
    }
    case "noise": {
      const value = parseNumber(findSpecValue(snapshot, ["uroven shuma", "shum db", "shum, db"]));
      return value !== null
        ? {
            key: "noiseLevelDb",
            value,
            source: "website_verified",
            sourceUrl: item.url,
            reply: `Я проверил карточку ${item.name} на сайте: уровень шума около ${value} дБ.`,
          }
        : null;
    }
    case "fuel_grade": {
      const value = findSpecValue(snapshot, ["oktan", "toplivo", "benzin"]);
      if (!value) return null;
      const match = value.match(/(АИ[- ]?92|АИ[- ]?95|AI[- ]?92|AI[- ]?95)/i);
      return match
        ? {
            key: "fuelGrade",
            value: match[1]!.toUpperCase().replace("AI", "АИ"),
            source: "website_verified",
            sourceUrl: item.url,
            reply: `Я проверил карточку ${item.name} на сайте: там указано топливо ${match[1]!.toUpperCase().replace("AI", "АИ")}.`,
          }
        : null;
    }
    case "power": {
      const value = parseNumber(findSpecValue(snapshot, ["moshchn", "nominalnaya moshchnost", "max moshchn"]));
      return value !== null
        ? {
            key: "powerKw",
            value,
            source: "website_verified",
            sourceUrl: item.url,
            reply: `Я проверил карточку ${item.name} на сайте: мощность около ${value} кВт.`,
          }
        : null;
    }
    case "weight": {
      const value = parseNumber(findSpecValue(snapshot, ["massa", "ves"]));
      return value !== null
        ? {
            key: "weightKg",
            value,
            source: "website_verified",
            sourceUrl: item.url,
            reply: `Я проверил карточку ${item.name} на сайте: масса около ${value} кг.`,
          }
        : null;
    }
    case "phases": {
      const value = parsePhase(findSpecValue(snapshot, ["fazy", "napryazhenie"]));
      return value !== null
        ? {
            key: "phases",
            value,
            source: "website_verified",
            sourceUrl: item.url,
            reply: `Я проверил карточку ${item.name} на сайте: это ${value === 3 ? "трехфазная" : "однофазная"} модель.`,
          }
        : null;
    }
    default:
      return null;
  }
}

async function estimateFactWithLlm(
  client: OpenAI | null,
  item: CatalogItem,
  kind: ProductFactKind,
  snapshot: ProductPageSnapshot | null,
): Promise<LlmEstimate | null> {
  if (!client) return null;
  if (kind !== "fuel_consumption") return null;

  const response = await client.responses.create({
    model: "gpt-5.4-mini",
    input: [
      {
        role: "system",
        content: [
          "Ты помогаешь ответить по характеристике генератора, когда точной цифры в локальном каталоге пока нет.",
          "Если точная цифра не подтверждена по карточке товара, не выдавай ее как факт.",
          "Дай только короткий русский текст без JSON.",
          "Формат: сначала скажи, что это предварительная оценка, затем дай правдоподобный ориентир, затем попроси дождаться проверки карточки/паспорта.",
        ].join("\n"),
      },
      {
        role: "user",
        content: [
          `Модель: ${item.name}`,
          `Категория: ${item.categoryRaw || item.category}`,
          `Из карточки уже известно: ${snapshot?.specs.map((spec) => `${spec.label}: ${spec.value}`).slice(0, 24).join("; ") || "нет точных данных"}`,
          "Нужен ориентир по расходу топлива.",
        ].join("\n"),
      },
    ],
  });

  const reply = (response.output_text || "").trim();
  return reply ? { reply } : null;
}

async function persistVerifiedFact(item: CatalogItem, fact: SiteFactResolution): Promise<void> {
  await updatePersistedKnowledge(item, {
    facts: {
      [fact.key]: fact.value,
    },
    factSources: {
      [fact.key]: {
        source: fact.source,
        sourceUrl: fact.sourceUrl,
        verifiedAt: new Date().toISOString(),
      },
    },
  });
}

function buildUnavailableReply(item: CatalogItem, kind: ProductFactKind): string {
  const topic: Record<ProductFactKind, string> = {
    fuel_consumption: "расходу топлива",
    fuel_grade: "марке бензина",
    fuel_type: "типу топлива",
    tank_volume: "объему бака",
    starter: "типу запуска",
    noise: "уровню шума",
    weight: "весу",
    price: "цене",
    power: "мощности",
    phases: "фазности",
    brand: "бренду",
    inverter: "инверторному исполнению",
    avr: "наличию AVR",
    portable: "переносному исполнению",
    reversible: "реверсивности",
    execution: "исполнению",
    cutter_type: "типу резчика",
    plate_type: "типу плиты",
    blade: "размеру диска",
    rebar_capacity: "диаметру арматуры",
    url: "ссылке",
  };

  return `Я проверил локальный каталог и карточку ${item.name}, но открытых подтвержденных данных по ${topic[kind]} сейчас не вижу. Чтобы не выдумывать цифру, лучше держать это как неподтвержденный вопрос и при необходимости добить его паспортом или дополнительной проверкой поставщика.`;
}

export async function resolveCatalogFactReply({
  message,
  category,
  session,
  store,
  client,
}: FactContext): Promise<CatalogFactResolution | null> {
  const normalized = normalizeText(message);
  if (normalized.includes("avr") && looksLikeAvrConsultation(normalized)) return null;
  if (looksLikeInverterConsultation(normalized)) return null;
  const factKind = detectFactKind(normalized);
  if (!factKind) return null;
  if (factKind === "noise" && looksLikeNoisePreferenceRefinement(normalized)) return null;
  if (factKind === "avr" && looksLikeAvrConsultation(normalized)) return null;
  if (factKind === "inverter" && looksLikeInverterConsultation(normalized)) return null;

  const item =
    resolveReferencedCatalogItem(message, category, session, store) ||
    (() => {
      if (category === "general") {
        return null;
      }

      const categoryState = session.categories[category];
      if (!categoryState) {
        return null;
      }

      return (
        (categoryState.selectedItemId ? findItemById(store, categoryState.selectedItemId) : null) ||
        (categoryState.lastRecommendedIds[0] ? findItemById(store, categoryState.lastRecommendedIds[0]) : null)
      );
    })();
  if (!item) return null;

  const persisted = await getPersistedKnowledge(item.id);
  const persistedReply = buildPersistedReply(item, factKind, persisted);
  if (persistedReply) {
    return {
      reply: persistedReply,
      itemId: item.id,
    };
  }

  const localVerified = buildLocalVerifiedReply(item, factKind);
  if (localVerified) {
    await persistVerifiedFact(item, localVerified);
    return {
      reply: localVerified.reply,
      itemId: item.id,
    };
  }

  const snapshot = await fetchProductPageSnapshot(item.url);
  const llmEstimate = await estimateFactWithLlm(client, item, factKind, snapshot);
  const siteFact = snapshot ? buildFactFromSnapshot(item, factKind, snapshot) : null;

  if (siteFact) {
    await persistVerifiedFact(item, siteFact);
    return {
      reply: siteFact.reply,
      itemId: item.id,
    };
  }

  if (llmEstimate) {
    await updatePersistedKnowledge(item, {
      negativeLookups: {
        [factKind]: {
          checkedAt: new Date().toISOString(),
          sourceUrl: item.url,
          reason: "site_lookup_missing_precise_fact",
        },
      },
    });

    return {
      reply: `${llmEstimate.reply}\n\nПока помечаю это именно как предварительную оценку, потому что точной подтвержденной цифры в карточке ${item.name} я не нашел.`,
      itemId: item.id,
    };
  }

  await updatePersistedKnowledge(item, {
    negativeLookups: {
      [factKind]: {
        checkedAt: new Date().toISOString(),
        sourceUrl: item.url,
        reason: "site_lookup_missing_precise_fact",
      },
    },
  });

  return {
    reply: buildUnavailableReply(item, factKind),
    itemId: item.id,
  };
}
