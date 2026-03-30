import { fetchProductImages } from "./images.js";
import { updatePersistedKnowledge } from "./knowledgeStore.js";
import { toPrettyPrice } from "./text.js";
import { verifyUsbSupport } from "./verification.js";
import type { ChatProductCard, SearchCandidate, SearchCriteria } from "./types.js";

function extractWarrantyText(candidate: SearchCandidate): string | null {
  const item = candidate.item;

  for (const spec of item.rawSpecs || []) {
    const label = spec.label.toLowerCase();
    if (label.includes("гарант") || label.includes("garanti")) {
      return spec.value.trim();
    }
  }

  const normalized = item.searchableText || "";
  const match = normalized.match(/garanti\w*(?: proizvoditelya)?\s+(\d+)\s*(mesyac\w*|god\w*|let)/);

  if (!match) {
    return null;
  }

  const [, amount, unitRaw] = match;
  const unit = unitRaw.startsWith("god") || unitRaw.startsWith("let") ? "г." : "мес.";
  return `${amount} ${unit}`;
}

function buildFacts(candidate: SearchCandidate): string[] {
  const item = candidate.item;
  const facts: string[] = [];
  const starter = item.structuredAttributes.starterType;
  const warranty = extractWarrantyText(candidate);

  if (item.brand) facts.push(item.brand);
  if (starter) {
    facts.push(starter);
  } else if (item.structuredAttributes.autostart === true) {
    facts.push("автозапуск");
  }
  if (item.inverter) {
    facts.push("инвертор");
  } else if (item.avr) {
    facts.push("AVR");
  }
  if (warranty) {
    facts.push(`гарантия ${warranty}`);
  }

  if (item.powerKw !== null) facts.push(`${item.powerKw} кВт`);
  if (item.fuel) facts.push(item.fuel);
  if (item.weightKg !== null) facts.push(`${item.weightKg} кг`);
  if (item.phases) facts.push(item.phases === 3 ? "3 фазы" : "1 фаза");

  return facts.slice(0, 5);
}

function isDomesticUse(criteria: SearchCriteria): boolean {
  return (
    criteria.applications.includes("dom") ||
    criteria.applications.includes("garazh") ||
    criteria.applications.includes("rezerv")
  );
}

function getScenarioLabel(criteria: SearchCriteria): {
  adjective: string;
  noun: string;
  context: string;
} {
  if (criteria.applications.includes("garazh")) {
    return {
      adjective: "гаражную",
      noun: "гаражный",
      context: "для гаража",
    };
  }

  if (criteria.applications.includes("rezerv")) {
    return {
      adjective: "резервную домашнюю",
      noun: "резервный",
      context: "как резерв для дома",
    };
  }

  if (criteria.applications.includes("dom")) {
    return {
      adjective: "дачную",
      noun: "бытовой",
      context: "для дачи и дома",
    };
  }

  return {
    adjective: "бытовую",
    noun: "бытовой",
    context: "под ваш бытовой сценарий",
  };
}

function normalizeNeedLabel(raw: string): string | null {
  const label = raw.trim().toLowerCase();

  if (!label) return null;
  if (label.includes("насос")) return "насос";
  if (label.includes("холодиль")) return "холодильник";
  if (label.includes("освещ") || label.includes("ламп")) return "свет";
  if (label.includes("микровол")) return "микроволновка";
  if (label.includes("чайник")) return "чайник";
  if (label.includes("котел")) return "котел";
  if (label.includes("роутер") || label.includes("интернет")) return "роутер";
  if (label.includes("телефон") || label.includes("usb")) return "usb-зарядка";
  if (label.includes("ноутбук")) return "ноутбук";
  if (label.includes("телевизор")) return "телевизор";

  return null;
}

function joinHumanList(parts: string[]): string {
  if (parts.length <= 1) {
    return parts[0] || "";
  }

  if (parts.length === 2) {
    return `${parts[0]} и ${parts[1]}`;
  }

  return `${parts.slice(0, -1).join(", ")} и ${parts[parts.length - 1]}`;
}

function buildNeedPhrase(criteria: SearchCriteria): string | null {
  const labels = criteria.applianceSummary
    .map((entry) => entry.split(":")[0]?.trim() || "")
    .map(normalizeNeedLabel)
    .filter(Boolean) as string[];
  const uniqueLabels = [...new Set(labels)].slice(0, 4);

  if (!uniqueLabels.length) {
    return null;
  }

  return joinHumanList(uniqueLabels);
}

function buildBenefit(
  candidate: SearchCandidate,
  criteria: SearchCriteria,
  hasConfirmedUsb: boolean,
  index: number,
  candidates: SearchCandidate[],
): string {
  const item = candidate.item;
  const reason = candidate.reasons[0];
  const secondReason = candidate.reasons[1];
  const cheapestPrice = Math.min(...candidates.map((entry) => entry.item.priceValue || Number.MAX_SAFE_INTEGER));
  const isCheapest = (item.priceValue || Number.MAX_SAFE_INTEGER) === cheapestPrice;
  const strongestPower = Math.max(...candidates.map((entry) => entry.item.powerKw || 0));
  const isPowerLeader = (item.powerKw || 0) === strongestPower && strongestPower > 0;
  const hasNonInverterAlternative = candidates.some((entry) => entry.item.id !== item.id && !entry.item.inverter);
  const previousCandidate = index > 0 ? candidates[index - 1] : null;
  const scenario = getScenarioLabel(criteria);
  const needPhrase = buildNeedPhrase(criteria);
  const needContext = needPhrase ? `под ${needPhrase}` : scenario.context;

  if (criteria.needsUsbOutput === true) {
    if (hasConfirmedUsb) {
      if (isCheapest) {
        return `Это самый доступный из подтвержденных USB-вариантов: мощности хватает ${needContext}, и USB-выход подтвержден по открытым источникам.`;
      }

      return `Подходит по мощности ${needContext}, и по модели подтвержден USB-выход для зарядки телефона или мелкой электроники.`;
    }

    return `По мощности модель сама по себе подходит ${needContext} без лишнего запаса, но встроенный USB по ней сейчас надежно не подтвержден, поэтому как USB-вариант я ее не выдаю.`;
  }

  if (isCheapest && candidates.length > 1) {
    return `Это самый доступный вариант в подходящей подборке: закрывает задачу ${needContext} без ухода в лишний запас и без переплаты за более тяжелый класс.`;
  }

  if (isPowerLeader && candidates.length > 1) {
    return needPhrase
      ? `Этот вариант стоит чуть выше в подборке за счет большего запаса по мощности: ${needContext} он спокойнее по резерву, особенно если часть нагрузки стартует одновременно.`
      : "Этот вариант стоит чуть выше в подборке за счет большего запаса по мощности: он ближе к сценарию, где важнее спокойный пуск насоса и небольшой резерв на будущее.";
  }

  if (item.inverter && hasNonInverterAlternative) {
    if (previousCandidate && !previousCandidate.item.inverter) {
      return `Этот вариант чуть дороже базового, зато здесь уже инверторный класс: ${needContext} это плюс по более аккуратной работе с электроникой и более комфортному формату в быту.`;
    }

    return `Инверторный формат здесь дает понятную выгоду: ${needContext} это более удобный класс без ухода в тяжелую станцию.`;
  }

  if (criteria.needsQuiet === true && item.inverter) {
    return "Инверторный формат обычно тише в бытовом сценарии, поэтому для дачи и вечернего освещения это более комфортный вариант.";
  }

  if (!criteria.fuels.length && isDomesticUse(criteria) && item.fuel && item.fuel.toLowerCase().includes("бенз")) {
    return `Это бензиновый ${scenario.noun} формат без лишней тяжести и без ухода в более дорогой дизельный класс ${scenario.context}.`;
  }

  if (isDomesticUse(criteria)) {
    return `Модель закрывает задачу ${needContext} без явного перебора по мощности и без ухода в тяжелую станцию.`;
  }

  if (reason && secondReason) {
    return `${index === 0 ? "Базовый плюс этого варианта" : "Плюс этого варианта"} в том, что ${reason}, и дополнительно ${secondReason}.`;
  }

  if (reason) {
    return `${index === 0 ? "Базовый плюс этого варианта" : "Плюс этого варианта"} в том, что ${reason}.`;
  }

  return "Это один из самых близких вариантов под ваш сценарий работы и текущую нагрузку.";
}

export async function buildProductCards(
  candidates: SearchCandidate[],
  criteria: SearchCriteria,
): Promise<ChatProductCard[]> {
  const cards = await Promise.all(
    candidates.map(async (candidate, index) => {
      const item = candidate.item;
      const images = await fetchProductImages(item);
      const verification = criteria.needsUsbOutput === true ? await verifyUsbSupport(item) : null;
      const hasConfirmedUsb = verification?.status === "confirmed" && verification.negativeSources.length === 0;

      await updatePersistedKnowledge(item, {
        images,
        facts: {
          powerKw: item.powerKw,
          fuel: item.fuel,
          inverter: item.inverter,
          avr: item.avr,
          portable: item.portable,
          reversible: item.reversible,
          phases: item.phases,
          weightKg: item.weightKg,
          priceValue: item.priceValue,
          priceText: item.priceText,
          brand: item.brand,
        },
      });

      return {
        itemName: item.name,
        itemUrl: item.url,
        imageUrl: images[0] || null,
        priceText: toPrettyPrice(item.priceValue, item.priceText),
        facts: buildFacts(candidate),
        benefit: buildBenefit(candidate, criteria, hasConfirmedUsb, index, candidates),
      } satisfies ChatProductCard;
    }),
  );

  return cards;
}
