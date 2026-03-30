const STOP_WORDS = new Set([
  "dlya",
  "chto",
  "eto",
  "ili",
  "kak",
  "mne",
  "nuzhno",
  "nuzhen",
  "nuzhna",
  "nuzhny",
  "nado",
  "est",
  "esli",
  "poka",
  "hochu",
  "mozhno",
  "kakoy",
  "kakaya",
  "kakie",
  "kakoe",
  "chtoby",
  "kogda",
  "gde",
  "seychas",
  "tolko",
  "imenno",
  "pod",
  "eshche",
  "li",
  "po",
  "na",
  "v",
  "vo",
  "i",
  "a",
  "no",
  "zhe",
  "by",
  "iz",
  "u",
  "k",
  "so",
  "za",
  "ne",
  "da",
  "net",
]);

const CYRILLIC_TO_LATIN: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  е: "e",
  ё: "e",
  ж: "zh",
  з: "z",
  и: "i",
  й: "y",
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "h",
  ц: "c",
  ч: "ch",
  ш: "sh",
  щ: "shch",
  ы: "y",
  э: "e",
  ю: "yu",
  я: "ya",
  ь: "",
  ъ: "",
};

export function normalizeText(value?: string | null): string {
  return (value || "")
    .toLowerCase()
    .replace(/./g, (char) => CYRILLIC_TO_LATIN[char] ?? char)
    .replace(/["'`]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeMeasurementText(value?: string | null): string {
  return (value || "")
    .toLowerCase()
    .replace(/./g, (char) => CYRILLIC_TO_LATIN[char] ?? char)
    .replace(/(\d)[,.](\d)/g, "$1§$2")
    .replace(/["'`]/g, " ")
    .replace(/[^\p{L}\p{N}§-]+/gu, " ")
    .replace(/§/g, ".")
    .replace(/\s+/g, " ")
    .trim();
}

export function tokenize(value?: string | null): string[] {
  return normalizeText(value)
    .split(" ")
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

export function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export function includesAny(text: string, variants: string[]): boolean {
  return variants.some((variant) => text.includes(variant));
}

function parseMetricNumber(rawNumber: string, rawUnit?: string): number {
  const value = Number(rawNumber.replace(",", "."));
  const unit = rawUnit?.toLowerCase() || "";

  if (!Number.isFinite(value)) {
    return 0;
  }

  if (unit.startsWith("mln")) return value * 1_000_000;
  if (unit.startsWith("tys") || unit === "k") return value * 1_000;

  return value;
}

export function extractBudget(text: string): { min: number | null; max: number | null; detected: boolean } {
  const normalized = normalizeMeasurementText(text);
  const unitPattern = "(?:tys(?:yach\\w*)?|mln|k)";
  const currencyPattern = "(?:rub|r|₽)";
  const hasBudgetCue = includesAny(normalized, [
    "byudzhet",
    "ulozh",
    "ukladyv",
    "po cene",
    "po tsene",
    "dorogo",
    "podeshevle",
    "deshevle",
    "pereplach",
    "tsenov",
    "stoimost",
  ]);
  const hasBudgetUnit = new RegExp(`\\b${unitPattern}\\b|\\b${currencyPattern}\\b`).test(normalized);

  if (!hasBudgetCue && !hasBudgetUnit) {
    return { min: null, max: null, detected: false };
  }

  const rangeMatch = normalized.match(
    new RegExp(
      `(?:ot\\s+)?(\\d+(?:[.,]\\d+)?)\\s*(${unitPattern})?\\s*(?:do|-)\\s*(\\d+(?:[.,]\\d+)?)\\s*(${unitPattern})?\\s*(?:${currencyPattern})?`,
    ),
  );
  if (rangeMatch) {
    return {
      min: parseMetricNumber(rangeMatch[1], rangeMatch[2]),
      max: parseMetricNumber(rangeMatch[3], rangeMatch[4]),
      detected: true,
    };
  }

  const maxMatch = normalized.match(new RegExp(`do\\s+(\\d+(?:[.,]\\d+)?)\\s*(${unitPattern})?\\s*(?:${currencyPattern})?`));
  if (maxMatch) {
    return {
      min: null,
      max: parseMetricNumber(maxMatch[1], maxMatch[2]),
      detected: true,
    };
  }

  const minMatch = normalized.match(new RegExp(`ot\\s+(\\d+(?:[.,]\\d+)?)\\s*(${unitPattern})?\\s*(?:${currencyPattern})?`));
  if (minMatch) {
    return {
      min: parseMetricNumber(minMatch[1], minMatch[2]),
      max: null,
      detected: true,
    };
  }

  return { min: null, max: null, detected: false };
}

export function extractPower(text: string): { target: number | null; min: number | null; max: number | null } {
  const normalized = normalizeMeasurementText(text);
  const matches = [...normalized.matchAll(/(\d+(?:[.,]\d+)?)\s*(kvt|kw|vt|w)/g)];
  if (!matches.length) {
    return { target: null, min: null, max: null };
  }

  const values = matches.map((match) => {
    const value = Number(match[1].replace(",", "."));
    const unit = match[2].toLowerCase();
    return unit === "vt" || unit === "w" ? value / 1000 : value;
  });

  const maxMatch = normalized.match(/do\s+(\d+(?:[.,]\d+)?)\s*(kvt|kw|vt|w)/);
  const minMatch = normalized.match(/ot\s+(\d+(?:[.,]\d+)?)\s*(kvt|kw|vt|w)/);

  return {
    target: Math.max(...values),
    min: minMatch
      ? (() => {
          const value = Number(minMatch[1].replace(",", "."));
          return minMatch[2] === "vt" || minMatch[2] === "w" ? value / 1000 : value;
        })()
      : null,
    max: maxMatch
      ? (() => {
          const value = Number(maxMatch[1].replace(",", "."));
          return maxMatch[2] === "vt" || maxMatch[2] === "w" ? value / 1000 : value;
        })()
      : null,
  };
}

export function extractWeightKg(text: string): { target: number | null; min: number | null; max: number | null } {
  const normalized = normalizeMeasurementText(text);
  const matches = [...normalized.matchAll(/(\d+(?:[.,]\d+)?)\s*kg/g)];
  if (!matches.length) {
    return { target: null, min: null, max: null };
  }

  const values = matches.map((match) => Number(match[1].replace(",", ".")));
  const maxMatch = normalized.match(/do\s+(\d+(?:[.,]\d+)?)\s*kg/);
  const minMatch = normalized.match(/ot\s+(\d+(?:[.,]\d+)?)\s*kg/);

  return {
    target: Math.max(...values),
    min: minMatch ? Number(minMatch[1].replace(",", ".")) : null,
    max: maxMatch ? Number(maxMatch[1].replace(",", ".")) : null,
  };
}

export function extractDepthMm(text: string): number | null {
  const normalized = normalizeMeasurementText(text);
  const mmMatch =
    normalized.match(/glubin\w*\s*(?:reza\s*)?(\d+(?:[.,]\d+)?)\s*mm/) ||
    normalized.match(/(\d+(?:[.,]\d+)?)\s*mm/);

  if (mmMatch) {
    return Math.round(Number(mmMatch[1].replace(",", ".")));
  }

  const cmMatch =
    normalized.match(/glubin\w*\s*(?:reza\s*)?(\d+(?:[.,]\d+)?)\s*sm/) ||
    normalized.match(/(\d+(?:[.,]\d+)?)\s*sm/);

  if (cmMatch) {
    return Math.round(Number(cmMatch[1].replace(",", ".")) * 10);
  }

  return null;
}

export function extractDiameterMm(text: string): number | null {
  const normalized = normalizeMeasurementText(text);
  const explicitMatch = normalized.match(/(?:diametr|pod\s+disk)\s*(\d+(?:[.,]\d+)?)\s*mm/);
  if (explicitMatch) {
    return Math.round(Number(explicitMatch[1].replace(",", ".")));
  }

  const commonBladeMatch = normalized.match(/\b(115|125|180|200|230|300|350|370|400|450)\s*mm\b/);
  return commonBladeMatch ? Math.round(Number(commonBladeMatch[1].replace(",", "."))) : null;
}

export function countTokenOverlap(queryTokens: string[], haystack: string): number {
  return queryTokens.reduce((score, token) => (haystack.includes(token) ? score + 1 : score), 0);
}

export function toPrettyPrice(value: number | null, fallback?: string | null): string | null {
  if (fallback) return fallback;
  if (value === null || !Number.isFinite(value)) return null;
  return `${new Intl.NumberFormat("ru-RU").format(Math.round(value))} ₽`;
}
