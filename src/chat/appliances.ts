import { includesAny, normalizeMeasurementText, normalizeText } from "./text.js";
import type { ApplianceItem, ApplianceLoadSource } from "./types.js";

type ApplianceProfile = {
  id: string;
  title: string;
  aliases: string[];
  runningWatts: number;
  startupWatts: number;
  defaultQuantity?: number;
  note?: string;
  deviceType?: string | null;
};

export type ApplianceMatch = ApplianceItem;

export type GeneratorLoadEstimate = {
  appliances: ApplianceMatch[];
  totalRunningWatts: number;
  totalPeakWatts: number;
  recommendedMinKw: number;
  recommendedComfortKw: number;
  summary: string[];
  confidence: "low" | "medium" | "high";
  needsUsbOutput: boolean;
  householdScenario: boolean;
};

const WORD_NUMBERS: Record<string, number> = {
  odin: 1,
  odna: 1,
  odno: 1,
  odnu: 1,
  dve: 2,
  dva: 2,
  tri: 3,
  chetyre: 4,
  pyat: 5,
  shest: 6,
  sem: 7,
  vosem: 8,
  devyat: 9,
  desyat: 10,
};

const APPLIANCE_PROFILES: ApplianceProfile[] = [
  {
    id: "led_lamp",
    title: "LED-освещение",
    aliases: ["lampoch", "svet", "osveshchen", "osveschen", "led", "svetodiod"],
    runningWatts: 10,
    startupWatts: 10,
    note: "Если лампы обычные накаливания, запас нужен больше.",
  },
  {
    id: "phone_usb",
    title: "зарядка телефона по USB",
    aliases: ["usb", "telefon", "smartfon", "zaryazhat telefon", "gadzh"],
    runningWatts: 20,
    startupWatts: 20,
  },
  {
    id: "router",
    title: "роутер / интернет",
    aliases: ["router", "wi fi", "wifi", "internet", "modem"],
    runningWatts: 15,
    startupWatts: 20,
  },
  {
    id: "laptop",
    title: "ноутбук",
    aliases: ["noutbuk", "laptop"],
    runningWatts: 90,
    startupWatts: 110,
  },
  {
    id: "tv",
    title: "телевизор",
    aliases: ["televizor", "tv"],
    runningWatts: 120,
    startupWatts: 150,
  },
  {
    id: "fridge",
    title: "холодильник",
    aliases: ["holodilnik", "morozil"],
    runningWatts: 250,
    startupWatts: 1200,
    note: "У холодильника важен пуск компрессора.",
  },
  {
    id: "boiler",
    title: "котел / автоматика отопления",
    aliases: ["kotel", "gazovyy kotel", "otopitelnyy kotel"],
    runningWatts: 150,
    startupWatts: 300,
    note: "Для котла важно стабильное питание и запас под запуск автоматики и насосов.",
  },
  {
    id: "well_pump",
    title: "водяной насос",
    aliases: ["nasos", "skvazhin", "pogruzh", "drenazh", "vodosnabzh"],
    runningWatts: 800,
    startupWatts: 2200,
    note: "Для насоса критичен пусковой ток, поэтому генератор не стоит брать впритык.",
    deviceType: "pump",
  },
  {
    id: "circulation_pump",
    title: "циркуляционный насос",
    aliases: ["cirkulyacion", "cirkulyatsion", "otoplen"],
    runningWatts: 120,
    startupWatts: 250,
    deviceType: "pump",
  },
  {
    id: "compressor",
    title: "компрессор",
    aliases: ["kompressor"],
    runningWatts: 1800,
    startupWatts: 4500,
    note: "У компрессора на старте есть заметный пусковой пик, поэтому генератор нельзя брать впритык.",
  },
  {
    id: "kettle",
    title: "электрочайник",
    aliases: ["chaynik", "chainik"],
    runningWatts: 2000,
    startupWatts: 2000,
  },
  {
    id: "microwave",
    title: "микроволновка",
    aliases: ["mikrovoln", "svch"],
    runningWatts: 1200,
    startupWatts: 1400,
  },
  {
    id: "angle_grinder",
    title: "болгарка",
    aliases: ["bolgark", "ushm"],
    runningWatts: 1200,
    startupWatts: 1800,
  },
  {
    id: "perforator",
    title: "перфоратор",
    aliases: ["perforator"],
    runningWatts: 1100,
    startupWatts: 1800,
  },
  {
    id: "drill",
    title: "дрель",
    aliases: ["drel"],
    runningWatts: 700,
    startupWatts: 1000,
  },
  {
    id: "air_conditioner",
    title: "кондиционер / сплит-система",
    aliases: ["kondicion", "split", "klimat"],
    runningWatts: 1500,
    startupWatts: 3000,
    note: "У кондиционера высокий пусковой ток компрессора — генератор нельзя брать впритык.",
    deviceType: null,
  },
  {
    id: "desktop_pc",
    title: "компьютер (настольный)",
    aliases: ["kompyuter", "sistemn", "pk"],
    runningWatts: 300,
    startupWatts: 400,
  },
  {
    id: "pos_terminal",
    title: "кассовый аппарат / POS-терминал",
    aliases: ["kassov", "pos terminal", "pos", "onlayn kass"],
    runningWatts: 150,
    startupWatts: 200,
  },
];

function roundKw(value: number): number {
  return Math.round(value * 10) / 10;
}

function parseQuantity(raw: string | undefined, fallback = 1): number {
  if (!raw) return fallback;
  if (/^\d+$/.test(raw)) {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric) || numeric <= 0 || numeric > 20 || numeric === 220 || numeric === 380) {
      return fallback;
    }

    return Math.max(1, numeric);
  }

  return WORD_NUMBERS[raw] || fallback;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasAliasMatch(text: string, alias: string): boolean {
  if (!alias) {
    return false;
  }

  if (alias.includes(" ")) {
    return text.includes(alias);
  }

  if (alias.length <= 3) {
    return new RegExp(`(?:^|\\s)${escapeRegExp(alias)}(?:$|\\s)`).test(text);
  }

  return text.includes(alias);
}

function detectQuantityNearAlias(text: string, aliases: string[], fallback = 1): number {
  for (const alias of aliases) {
    const pattern = new RegExp(
      `(\\d+|odin|odna|odno|odnu|dva|dve|tri|chetyre|pyat|shest|sem|vosem|devyat|desyat)\\s+${escapeRegExp(alias)}`,
    );
    const match = text.match(pattern);
    if (match) {
      return parseQuantity(match[1], fallback);
    }
  }

  return fallback;
}

function toWatts(valueRaw: string, unitRaw: string): number {
  const numeric = Number(valueRaw.replace(",", "."));
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return 0;
  }

  const unit = unitRaw.toLowerCase();
  return unit === "kvt" || unit === "kw" ? Math.round(numeric * 1000) : Math.round(numeric);
}

function detectPowerNearAlias(text: string, aliases: string[]): number | null {
  for (const alias of aliases) {
    const escapedAlias = escapeRegExp(alias);
    const patterns = [
      new RegExp(`${escapedAlias}[^\\d]{0,20}(\\d+(?:[.,]\\d+)?)\\s*(kvt|kw|vt|w)`),
      new RegExp(`(\\d+(?:[.,]\\d+)?)\\s*(kvt|kw|vt|w)[^\\n]{0,20}${escapedAlias}`),
    ];

    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (!match) {
        continue;
      }

      const watts = toWatts(match[1], match[2]);
      if (watts > 0) {
        return watts;
      }
    }
  }

  return null;
}

function isOptionalApplianceMention(text: string, aliases: string[]): boolean {
  const optionalCue = "(?:ne obyazatel\\w*|inogda|epizodich\\w*|bylo by udobno|ne v pervuyu ochered)";

  for (const alias of aliases) {
    const escapedAlias = escapeRegExp(alias);
    const patterns = [
      new RegExp(`${escapedAlias}.{0,28}${optionalCue}`),
      new RegExp(`${optionalCue}.{0,28}${escapedAlias}`),
    ];

    if (patterns.some((pattern) => pattern.test(text))) {
      return true;
    }
  }

  return false;
}

function sourceWeight(source: ApplianceLoadSource | undefined): number {
  switch (source) {
    case "live_web":
      return 4;
    case "knowledge_store":
      return 3;
    case "llm":
      return 2;
    case "built_in":
    default:
      return 1;
  }
}

function getSpecificityWeight(item: ApplianceMatch): number {
  return (item.assumed ? 0 : 1) + sourceWeight(item.source);
}

function createApplianceMatch(profile: ApplianceProfile, text: string): ApplianceMatch | null {
  if (!profile.aliases.some((alias) => hasAliasMatch(text, alias))) {
    return null;
  }

  if (
    ["kettle", "microwave", "angle_grinder", "perforator", "drill"].includes(profile.id) &&
    isOptionalApplianceMention(text, profile.aliases)
  ) {
    return null;
  }

  const quantity = detectQuantityNearAlias(text, profile.aliases, profile.defaultQuantity || 1);
  const explicitRunningWatts = profile.deviceType === "pump" ? detectPowerNearAlias(text, profile.aliases) : null;
  const runningWatts = (explicitRunningWatts || profile.runningWatts) * quantity;
  const startupWattsBase =
    explicitRunningWatts !== null
      ? profile.deviceType === "pump"
        ? Math.round(explicitRunningWatts * 2.4)
        : profile.id === "fridge"
          ? Math.max(Math.round(explicitRunningWatts * 3.2), explicitRunningWatts)
          : Math.max(profile.startupWatts, explicitRunningWatts)
      : profile.startupWatts;

  return {
    id: profile.id,
    title: profile.title,
    quantity,
    runningWatts,
    startupWatts: startupWattsBase * quantity,
    assumed: explicitRunningWatts === null && !/\d+/.test(text) && quantity === (profile.defaultQuantity || 1),
    note: profile.note,
    deviceType: profile.deviceType || null,
    source: "built_in",
  };
}

function mergeMatches(matches: ApplianceMatch[]): ApplianceMatch[] {
  const deduped = new Map<string, ApplianceMatch>();

  for (const match of matches) {
    const key = match.deviceType === "pump" ? "device:pump" : match.id;
    const current = deduped.get(key);
    if (!current) {
      deduped.set(key, match);
      continue;
    }

    deduped.set(key, getSpecificityWeight(match) >= getSpecificityWeight(current) ? match : current);
  }

  return [...deduped.values()];
}

export function mergeApplianceMatches(current: ApplianceMatch[], patch: ApplianceMatch[]): ApplianceMatch[] {
  return mergeMatches([...(current || []), ...(patch || [])]);
}

function buildSummary(matches: ApplianceMatch[], totalRunningWatts: number, totalPeakWatts: number): string[] {
  const summary = matches.slice(0, 4).map((match) => {
    const quantity = match.quantity > 1 ? `${match.quantity} шт.` : "1 шт.";
    const label =
      match.brand && match.model ? `${match.title} ${match.brand} ${match.model}` : match.title;
    return `${label}: ${quantity}, около ${match.runningWatts} Вт`;
  });

  summary.push(`рабочая нагрузка около ${Math.round(totalRunningWatts)} Вт`);

  if (totalPeakWatts > totalRunningWatts + 200) {
    summary.push(`пиковая нагрузка на пуске около ${Math.round(totalPeakWatts)} Вт`);
  }

  return summary;
}

function isStaggeredBaselineAppliance(match: ApplianceMatch): boolean {
  if (match.deviceType === "pump") {
    return false;
  }

  return ![
    "well_pump",
    "circulation_pump",
    "compressor",
    "air_conditioner",
    "kettle",
    "microwave",
    "angle_grinder",
    "perforator",
    "drill",
  ].includes(match.id);
}

function calculateStaggeredDomesticLoad(merged: ApplianceMatch[]): {
  totalRunningWatts: number;
  totalPeakWatts: number;
} {
  const baselineMatches = merged.filter(isStaggeredBaselineAppliance);
  const stagedMatches = merged.filter((match) => !isStaggeredBaselineAppliance(match));
  const baselineRunningWatts = baselineMatches.reduce((sum, match) => sum + match.runningWatts, 0);
  const maxStagedRunningWatts = stagedMatches.reduce((max, match) => Math.max(max, match.runningWatts), 0);
  const totalRunningWatts = baselineRunningWatts + maxStagedRunningWatts;

  let totalPeakWatts = Math.max(totalRunningWatts, baselineRunningWatts);
  for (const match of merged) {
    const peakWatts = Math.max(match.runningWatts, match.startupWatts);
    const baselineWithoutOwnRunning = isStaggeredBaselineAppliance(match)
      ? baselineRunningWatts - match.runningWatts
      : baselineRunningWatts;
    totalPeakWatts = Math.max(totalPeakWatts, baselineWithoutOwnRunning + peakWatts);
  }

  return {
    totalRunningWatts,
    totalPeakWatts,
  };
}

function buildEstimateFromMatches(
  matches: ApplianceMatch[],
  options: { needsUsbOutput?: boolean; householdScenario?: boolean; staggeredHeavyLoads?: boolean },
): GeneratorLoadEstimate | null {
  if (!matches.length) {
    return null;
  }

  const merged = mergeMatches(matches);
  if (!merged.length) {
    return null;
  }

  const sizing =
    options.staggeredHeavyLoads === true
      ? calculateStaggeredDomesticLoad(merged)
      : {
          totalRunningWatts: merged.reduce((sum, match) => sum + match.runningWatts, 0),
          totalPeakWatts: merged.reduce((sum, match) => sum + Math.max(match.runningWatts, match.startupWatts), 0),
        };
  const totalRunningWatts = sizing.totalRunningWatts;
  const totalPeakWatts = sizing.totalPeakWatts;
  const recommendedMinKw = roundKw(totalPeakWatts / 1000);
  const recommendedComfortKw = roundKw(
    Math.max((totalRunningWatts * 1.35) / 1000, (totalPeakWatts * 1.12) / 1000),
  );

  const confidence =
    merged.some((match) => match.source === "knowledge_store" || match.source === "llm")
      ? "high"
      : merged.some((match) => !match.assumed)
        ? "medium"
        : "low";

  return {
    appliances: merged,
    totalRunningWatts,
    totalPeakWatts,
    recommendedMinKw,
    recommendedComfortKw,
    summary: buildSummary(merged, totalRunningWatts, totalPeakWatts),
    confidence,
    needsUsbOutput: options.needsUsbOutput === true,
    householdScenario: options.householdScenario !== false,
  };
}

function sanitizeApplianceMatchingText(text: string): string {
  return text
    .replace(/\botklyuchen\w*\s+svet\w*\b/g, " ")
    .replace(/\bbez\s+svet\w*\b/g, " ")
    .replace(/\bpropal\w*\s+svet\w*\b/g, " ")
    .replace(/\bsvet\w*\s+net\b/g, " ");
}

export function estimateGeneratorLoad(message: string): GeneratorLoadEstimate | null {
  const text = normalizeMeasurementText(message);
  const sanitizedText = sanitizeApplianceMatchingText(text);
  const matches = mergeMatches(
    APPLIANCE_PROFILES
      .map((profile) => createApplianceMatch(profile, sanitizedText))
      .filter(Boolean) as ApplianceMatch[],
  );
  const needsUsbOutput = detectGeneratorUsbNeed(sanitizedText);
  const householdScenario = includesAny(text, ["dom", "dach", "garazh", "kottedzh", "byt"]);

  if (!matches.length && !needsUsbOutput && !householdScenario) {
    return null;
  }

  if (!matches.length || matches.every((match) => match.id === "phone_usb")) {
    return null;
  }

  const staggeredHeavyLoads =
    includesAny(sanitizedText, ["po ocheredi", "ne srazu", "otdelno", "po otdelnosti"]) &&
    !includesAny(sanitizedText, ["vse vmeste", "odnovremen"]);

  return buildEstimateFromMatches(matches, {
    needsUsbOutput,
    householdScenario,
    staggeredHeavyLoads,
  });
}

export function detectGeneratorUsbNeed(text: string): boolean {
  if (text.includes("usb")) {
    return true;
  }

  const mentionsPortableDevices = includesAny(text, ["telefon", "smartfon", "gadzh"]);
  const mentionsCharging = includesAny(text, ["zaryad", "podzaryad", "zaryazhat"]);
  const looksLikeToolBatteryContext = includesAny(text, ["instrument", "shurupovert", "akkumulyator", "batare"]);

  if (looksLikeToolBatteryContext) {
    return false;
  }

  return mentionsPortableDevices || (mentionsPortableDevices && mentionsCharging);
}

export function estimateGeneratorLoadFromAppliances(
  appliances: ApplianceMatch[],
  options: { needsUsbOutput?: boolean; householdScenario?: boolean; staggeredHeavyLoads?: boolean } = {},
): GeneratorLoadEstimate | null {
  return buildEstimateFromMatches(appliances, options);
}
