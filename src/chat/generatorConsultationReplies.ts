import type { ReplyContext, SearchCandidate } from "./types.js";
import { includesAny, normalizeText } from "./text.js";

function formatKw(value: number | null): string | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }

  const rounded = value >= 10 ? value.toFixed(0) : value.toFixed(2);
  return rounded.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1").replace(".", ",");
}

function getGeneratorPool(context: ReplyContext): SearchCandidate[] {
  return context.result.candidatePool || context.session.categories.generator?.candidatePool || [];
}

function countGeneratorFormats(pool: SearchCandidate[]): { inverter: number; regular: number } {
  let inverter = 0;
  let regular = 0;

  for (const candidate of pool) {
    const fuel = normalizeText(candidate.item.fuel || candidate.item.structuredAttributes.fuelType || "");
    const isGasoline = fuel.includes("benzin");
    if (!isGasoline) {
      continue;
    }

    if (candidate.item.inverter || candidate.item.structuredAttributes.inverter === true) {
      inverter += 1;
    } else {
      regular += 1;
    }
  }

  return { inverter, regular };
}

function buildLoadLine(context: ReplyContext): string | null {
  const running = formatKw(context.criteria.estimatedRunningKw);
  const peak = formatKw(context.criteria.estimatedPeakKw);

  if (!running && !peak) {
    return null;
  }

  if (running && peak) {
    return `По тому, что уже знаем, ориентир сейчас такой: рабочая нагрузка около ${running} кВт, пусковой пик около ${peak} кВт.`;
  }

  if (running) {
    return `По тому, что уже знаем, рабочая нагрузка сейчас около ${running} кВт.`;
  }

  return `По тому, что уже знаем, пусковой пик сейчас около ${peak} кВт.`;
}

export function buildGeneratorFormatComparisonReply(context: ReplyContext): string | null {
  if (context.category !== "generator") {
    return null;
  }

  const normalized = normalizeText(context.query);
  const mentionsInverter = includesAny(normalized, ["invertorn", "invertor", "inverter"]);
  const mentionsRegular = includesAny(normalized, [
    "obychnyy benzinovyy",
    "obychnyy generator",
    "obychnyy",
    "bez invertora",
    "ne invertorn",
  ]);
  const asksComparison = includesAny(normalized, [
    "pochemu",
    "zachem",
    "obyazatelen",
    "nuzhen li",
    "nuzhno li",
    "pravda",
    "racionalnee",
    "stoit li",
    "chem otlicha",
    "sravni",
    "sravnite",
    "a ne",
  ]);

  if (!mentionsInverter || (!mentionsRegular && !asksComparison)) {
    return null;
  }

  if (
    includesAny(normalized, [
      "dlya kotla obyazatelno",
      "tolko invert",
      "avr reshaet vse",
      "benzinovyy i dizelnyy",
      "dizelnyy i benzinovyy",
    ])
  ) {
    return null;
  }

  const loadLine = buildLoadLine(context);
  const pool = getGeneratorPool(context);
  const counts = countGeneratorFormats(pool);
  const needsQuiet = context.criteria.needsQuiet === true;
  const sensitiveLoad = context.criteria.applianceSummary.some((entry) =>
    includesAny(normalizeText(entry), ["kotel", "router", "elektronik", "nasos", "holodilnik"]),
  );

  const lines = [
    "Инверторный генератор не обязателен сам по себе. Сначала подбираю генератор по реальной нагрузке, пусковому пику и формату задачи, а уже потом смотрю, нужен ли именно инверторный формат.",
    loadLine,
    needsQuiet || sensitiveLoad
      ? "Инверторный формат стоит смотреть первым, когда важны тишина, ночной запуск рядом с домом, компактность или более деликатная работа с чувствительной электроникой."
      : "Инверторный формат имеет смысл, когда важны тишина, компактность и более деликатная работа с чувствительной электроникой, но это не универсальное требование для любого сценария.",
    "Обычный бензиновый генератор уместен, когда важнее честный запас под насос, холодильник и стартовые пики, а также более широкий выбор по цене без обязательной переплаты за тихий формат.",
    counts.regular > 0 && counts.inverter > 0
      ? `В текущем релевантном пуле уже вижу ${counts.regular} обычных бензиновых и ${counts.inverter} инверторных вариантов, так что выбор не упирается в одну модель.`
      : counts.regular > 0
        ? `Сейчас в релевантном пуле уже есть как минимум ${counts.regular} обычных бензиновых вариантов, так что не упираюсь в один инверторный сценарий.`
        : counts.inverter > 0
          ? `Сейчас в релевантном пуле уже есть ${counts.inverter} инверторных вариантов, но при желании я отдельно пересоберу и обычные бензиновые позиции.`
          : null,
    context.result.status === "clarify"
      ? "Как только закроем последнее обязательное уточнение по нагрузке, покажу отдельно обычные и инверторные варианты из каталога и коротко сравню их по цене, запасу и шуму."
      : "Если хотите, следующим сообщением покажу отдельно обычные и инверторные варианты из каталога и коротко сравню их по цене, запасу и шуму.",
  ];

  return lines.filter(Boolean).join("\n\n");
}
