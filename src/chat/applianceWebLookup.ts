import { load } from "cheerio";
import { fetchProductPageSnapshot } from "./productPage.js";
import { includesAny, unique } from "./text.js";

export type ApplianceTechnicalDetails = {
  voltageV: number | null;
  flowRateLph: number | null;
  headMeters: number | null;
  suctionDepthM: number | null;
  pressureBar: number | null;
  weightKg: number | null;
};

export type LiveResolvedPumpKnowledge = {
  label: string;
  brand: string | null;
  model: string | null;
  runningWatts: number | null;
  startupWatts: number | null;
  confidence: "low" | "medium" | "high";
  note?: string;
  source: "live_web";
  sourceUrl: string | null;
  sourceTitle: string | null;
  evidence: string[];
  technicalDetails: ApplianceTechnicalDetails;
};

type PumpDescriptor = {
  label: string;
  brand: string | null;
  model: string | null;
};

type SearchSnippet = {
  url: string;
  title: string;
  snippet: string;
};

type PowerEvidence = {
  runningWatts: number;
  startupWatts: number | null;
  sourceUrl: string;
  sourceTitle: string;
  evidenceText: string;
  trustScore: number;
  technicalDetails: Partial<ApplianceTechnicalDetails>;
};

const RETAILER_HOST_TOKENS = [
  "ozon",
  "wildberries",
  "market.yandex",
  "yandex.market",
  "megamarket",
  "vseinstrumenti",
  "alltools",
  "leroymerlin",
  "avito",
  "satu",
  "prom",
  "tiu",
  "onlinetrade",
  "dns",
  "citilink",
];

const searchCache = new Map<string, SearchSnippet[]>();
const liveLookupCache = new Map<string, LiveResolvedPumpKnowledge | null>();

const LOCAL_CYRILLIC_TO_LATIN: Record<string, string> = {
  "\u0430": "a",
  "\u0431": "b",
  "\u0432": "v",
  "\u0433": "g",
  "\u0434": "d",
  "\u0435": "e",
  "\u0451": "e",
  "\u0436": "zh",
  "\u0437": "z",
  "\u0438": "i",
  "\u0439": "y",
  "\u043a": "k",
  "\u043b": "l",
  "\u043c": "m",
  "\u043d": "n",
  "\u043e": "o",
  "\u043f": "p",
  "\u0440": "r",
  "\u0441": "s",
  "\u0442": "t",
  "\u0443": "u",
  "\u0444": "f",
  "\u0445": "h",
  "\u0446": "c",
  "\u0447": "ch",
  "\u0448": "sh",
  "\u0449": "shch",
  "\u044b": "y",
  "\u044d": "e",
  "\u044e": "yu",
  "\u044f": "ya",
  "\u044c": "",
  "\u044a": "",
};

function compact(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function normalizeLookupText(value?: string | null): string {
  return (value || "")
    .toLowerCase()
    .replace(/[\u0430-\u044f\u0451]/g, (char) => LOCAL_CYRILLIC_TO_LATIN[char] ?? char)
    .replace(/["'`]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeSearchResultUrl(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.hostname.includes("duckduckgo.com")) {
      const wrapped = url.searchParams.get("uddg");
      if (wrapped) {
        return decodeURIComponent(wrapped);
      }
    }

    return normalizeUrl(url.toString());
  } catch {
    return null;
  }
}

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isRetailerHost(hostname: string): boolean {
  return RETAILER_HOST_TOKENS.some((token) => hostname.includes(token));
}

function brandToken(brand: string | null): string | null {
  if (!brand) {
    return null;
  }

  const normalized = normalizeLookupText(brand).replace(/\s+/g, "");
  return normalized || null;
}

function computeTrustScore(url: string, brand: string | null, title: string, sourceKind: "snippet" | "page"): number {
  const hostname = hostnameOf(url);
  const normalizedTitle = normalizeLookupText(title);
  const brandNeedle = brandToken(brand);
  const retailer = isRetailerHost(hostname);
  const vendorLike = Boolean(brandNeedle && hostname.includes(brandNeedle) && !retailer);
  const pdfLike = /\.pdf(?:$|\?)/i.test(url);

  if (vendorLike && sourceKind === "page") {
    return 100;
  }

  if (vendorLike && sourceKind === "snippet") {
    return pdfLike ? 96 : 94;
  }

  if (retailer && sourceKind === "page") {
    return 78;
  }

  if (retailer && sourceKind === "snippet") {
    return 68;
  }

  if (pdfLike) {
    return 84;
  }

  if (includesAny(normalizedTitle, ["instruk", "manual", "rukovodstvo", "catalog", "katalog"])) {
    return 82;
  }

  return sourceKind === "page" ? 62 : 52;
}

function buildDescriptorNeedles(descriptor: PumpDescriptor): string[] {
  const tokens = unique(
    [
      descriptor.label,
      descriptor.brand,
      descriptor.model,
      ...normalizeLookupText(descriptor.label).split(" "),
      ...normalizeLookupText(descriptor.model || "").split(" "),
    ].filter(Boolean) as string[],
  )
    .map((value) => normalizeLookupText(value))
    .filter(Boolean);

  return unique(tokens).filter((token) => token.length >= 2);
}

function sourceMentionsDescriptor(text: string, descriptor: PumpDescriptor): boolean {
  const normalized = normalizeLookupText(text);
  if (!normalized) {
    return false;
  }

  const needles = buildDescriptorNeedles(descriptor);
  const strongNeedles = needles.filter((needle) => /\d/.test(needle));

  if (strongNeedles.length > 0 && !strongNeedles.some((needle) => normalized.includes(needle))) {
    return false;
  }

  const overlap = needles.filter((needle) => normalized.includes(needle)).length;
  return overlap >= Math.min(2, needles.length);
}

function parseUnitNumber(value: string): number | null {
  const match = value.match(/(\d+(?:[.,]\d+)?)/);
  if (!match) {
    return null;
  }

  const numeric = Number(match[1]!.replace(",", "."));
  return Number.isFinite(numeric) ? numeric : null;
}

function parseWatts(raw: string): number | null {
  const normalized = normalizeLookupText(raw);
  const match = normalized.match(/(\d+(?:[.,]\d+)?)\s*(kvt|kw|vt|w)\b/iu);
  if (!match) {
    return null;
  }

  const value = Number(match[1]!.replace(",", "."));
  if (!Number.isFinite(value)) {
    return null;
  }

  const unit = match[2]!.toLowerCase();
  const watts = unit === "kvt" || unit === "kw" ? value * 1000 : value;

  if (watts < 80 || watts > 8000) {
    return null;
  }

  return Math.round(watts);
}

function parseMetricValue(raw: string, units: string[]): number | null {
  const normalized = normalizeLookupText(raw);
  if (!units.some((unit) => normalized.includes(unit))) {
    return null;
  }

  return parseUnitNumber(raw);
}

function emptyTechnicalDetails(): ApplianceTechnicalDetails {
  return {
    voltageV: null,
    flowRateLph: null,
    headMeters: null,
    suctionDepthM: null,
    pressureBar: null,
    weightKg: null,
  };
}

function mergeTechnicalDetails(
  base: ApplianceTechnicalDetails,
  patch: Partial<ApplianceTechnicalDetails>,
): ApplianceTechnicalDetails {
  return {
    voltageV: patch.voltageV ?? base.voltageV,
    flowRateLph: patch.flowRateLph ?? base.flowRateLph,
    headMeters: patch.headMeters ?? base.headMeters,
    suctionDepthM: patch.suctionDepthM ?? base.suctionDepthM,
    pressureBar: patch.pressureBar ?? base.pressureBar,
    weightKg: patch.weightKg ?? base.weightKg,
  };
}

function extractTechnicalDetails(lines: Array<{ label: string; value: string }>, bodyText: string): ApplianceTechnicalDetails {
  let details = emptyTechnicalDetails();

  const updateFromPair = (label: string, value: string) => {
    const normalizedLabel = normalizeLookupText(label);

    if (normalizedLabel.includes("napryazh")) {
      details = mergeTechnicalDetails(details, {
        voltageV: parseMetricValue(value, [" v", "vt", "v "]),
      });
    }

    if (includesAny(normalizedLabel, ["proizvoditel", "flow"])) {
      details = mergeTechnicalDetails(details, {
        flowRateLph: parseMetricValue(value, ["l h", "lph", "l ch", "lchas"]),
      });
    }

    if (includesAny(normalizedLabel, ["vysota podachi", "napor", "head"])) {
      details = mergeTechnicalDetails(details, {
        headMeters: parseMetricValue(value, [" m"]),
      });
    }

    if (includesAny(normalizedLabel, ["glubina vsasyv", "suction"])) {
      details = mergeTechnicalDetails(details, {
        suctionDepthM: parseMetricValue(value, [" m"]),
      });
    }

    if (includesAny(normalizedLabel, ["davlen", "pressure"])) {
      details = mergeTechnicalDetails(details, {
        pressureBar: parseMetricValue(value, ["бар", "bar"]),
      });
    }

    if (normalizedLabel === "ves" || includesAny(normalizedLabel, ["ves netto", "weight"])) {
      details = mergeTechnicalDetails(details, {
        weightKg: parseMetricValue(value, ["kg", "kg"]),
      });
    }
  };

  for (const line of lines) {
    updateFromPair(line.label, line.value);
  }

  const normalizedBody = normalizeLookupText(bodyText);
  const voltageBody = normalizedBody.match(/(?:napryazhenie|voltage)[^0-9]{0,25}(\d+(?:[.,]\d+)?)\s*v\b/iu);
  if (voltageBody) {
    details.voltageV = details.voltageV ?? Number(voltageBody[1]!.replace(",", "."));
  }

  return details;
}

function extractPowerFromLabelValue(label: string, value: string): { runningWatts: number | null; startupWatts: number | null } {
  const normalizedLabel = normalizeLookupText(label);
  const watts = parseWatts(value);
  if (!watts) {
    return { runningWatts: null, startupWatts: null };
  }

  if (includesAny(normalizedLabel, ["puskov", "start", "surge"])) {
    return { runningWatts: null, startupWatts: watts };
  }

  if (
    includesAny(normalizedLabel, [
      "potreblyaemaya moshchnost",
      "moshchnost",
      "nominalnaya moshchnost",
      "power consumption",
      "rated power",
      "motor power",
    ]) &&
    !includesAny(normalizedLabel, ["proizvoditel", "pressure", "napor", "tok", "weight"])
  ) {
    return { runningWatts: watts, startupWatts: null };
  }

  return { runningWatts: null, startupWatts: null };
}

function extractPowerFromText(text: string): { runningWatts: number | null; startupWatts: number | null } {
  const normalized = normalizeLookupText(text);

  const startupMatch = normalized.match(
    /(?:puskov(?:aya|oy)?|start(?:ing)?|surge)[^0-9]{0,30}(\d+(?:[.,]\d+)?)\s*(kvt|kw|vt|w)\b/iu,
  );
  const runningMatch = normalized.match(
    /(?:potreblyaemaya|nominalnaya|elektricheskaya|vhodnaya|rated|motor)?\s*moshchnost(?:y|i)?[^0-9]{0,25}(\d+(?:[.,]\d+)?)\s*(kvt|kw|vt|w)\b/iu,
  ) ||
    normalized.match(/(?:power consumption|motor power|rated power)[^0-9]{0,25}(\d+(?:[.,]\d+)?)\s*(kvt|kw|vt|w)\b/iu);

  const parseMatch = (match: RegExpMatchArray | null): number | null => {
    if (!match) {
      return null;
    }

    const raw = `${match[1]} ${match[2]}`;
    return parseWatts(raw);
  };

  return {
    runningWatts: parseMatch(runningMatch),
    startupWatts: parseMatch(startupMatch),
  };
}

function estimatePumpStartupWatts(runningWatts: number): number {
  return Math.round(runningWatts * 2.4);
}

async function searchDuckDuckGo(query: string): Promise<SearchSnippet[]> {
  if (searchCache.has(query)) {
    return searchCache.get(query)!;
  }

  try {
    const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
      signal: AbortSignal.timeout(8000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });

    if (!response.ok) {
      searchCache.set(query, []);
      return [];
    }

    const html = await response.text();
    const $ = load(html);
    const results: SearchSnippet[] = [];

    $(".result").each((_, element) => {
      const titleNode = $(element).find(".result__title a, .result__a").first();
      const snippetNode = $(element).find(".result__snippet").first();
      const url = normalizeSearchResultUrl(titleNode.attr("href") || "");
      const title = compact(titleNode.text());
      const snippet = compact(snippetNode.text());
      if (url && title) {
        results.push({ url, title, snippet });
      }
    });

    const deduped = unique(results.map((result) => result.url)).map(
      (url) => results.find((result) => result.url === url)!,
    );
    searchCache.set(query, deduped);
    return deduped;
  } catch {
    searchCache.set(query, []);
    return [];
  }
}

function buildQueries(descriptor: PumpDescriptor): string[] {
  return unique(
    [
      `${descriptor.label} насос мощность`,
      `${descriptor.label} "потребляемая мощность"`,
      `${descriptor.label} power consumption`,
      `${descriptor.label} характеристики`,
    ].filter(Boolean),
  );
}

function addEvidence(
  collection: PowerEvidence[],
  entry: PowerEvidence | null,
): void {
  if (!entry || entry.runningWatts <= 0) {
    return;
  }

  const duplicate = collection.some(
    (candidate) =>
      candidate.sourceUrl === entry.sourceUrl &&
      candidate.runningWatts === entry.runningWatts &&
      candidate.evidenceText === entry.evidenceText,
  );

  if (!duplicate) {
    collection.push(entry);
  }
}

function buildEvidenceFromText(
  descriptor: PumpDescriptor,
  url: string,
  title: string,
  text: string,
  sourceKind: "snippet" | "page",
): PowerEvidence | null {
  const combined = `${title} ${text}`.trim();
  if (!sourceMentionsDescriptor(combined, descriptor)) {
    return null;
  }

  const power = extractPowerFromText(combined);
  if (!power.runningWatts) {
    return null;
  }

  const trustScore = computeTrustScore(url, descriptor.brand, title, sourceKind);
  return {
    runningWatts: power.runningWatts,
    startupWatts: power.startupWatts,
    sourceUrl: url,
    sourceTitle: title,
    evidenceText: compact(combined).slice(0, 240),
    trustScore,
    technicalDetails: extractTechnicalDetails([], combined),
  };
}

async function inspectSearchResult(
  descriptor: PumpDescriptor,
  result: SearchSnippet,
): Promise<PowerEvidence[]> {
  const evidence: PowerEvidence[] = [];

  addEvidence(
    evidence,
    buildEvidenceFromText(descriptor, result.url, result.title, result.snippet, "snippet"),
  );

  if (/\.pdf(?:$|\?)/i.test(result.url)) {
    return evidence;
  }

  const snapshot = await fetchProductPageSnapshot(result.url);
  if (!snapshot) {
    return evidence;
  }

  const combinedText = `${snapshot.title} ${snapshot.specs.map((spec) => `${spec.label}: ${spec.value}`).join(" ")} ${snapshot.text}`;
  if (!sourceMentionsDescriptor(combinedText, descriptor)) {
    return evidence;
  }

  const details = extractTechnicalDetails(snapshot.specs, snapshot.text);
  let explicitStartup: number | null = null;
  let runningWatts: number | null = null;

  for (const spec of snapshot.specs) {
    const parsed = extractPowerFromLabelValue(spec.label, spec.value);
    if (parsed.runningWatts !== null) {
      runningWatts = runningWatts ?? parsed.runningWatts;
    }

    if (parsed.startupWatts !== null) {
      explicitStartup = explicitStartup ?? parsed.startupWatts;
    }
  }

  if (runningWatts === null) {
    const parsedFromBody = extractPowerFromText(combinedText);
    runningWatts = parsedFromBody.runningWatts;
    explicitStartup = explicitStartup ?? parsedFromBody.startupWatts;
  }

  if (runningWatts !== null) {
    addEvidence(evidence, {
      runningWatts,
      startupWatts: explicitStartup,
      sourceUrl: result.url,
      sourceTitle: snapshot.title || result.title,
      evidenceText: snapshot.specs
        .slice(0, 8)
        .map((spec) => `${spec.label}: ${spec.value}`)
        .join("; ")
        .slice(0, 260),
      trustScore: computeTrustScore(result.url, descriptor.brand, snapshot.title || result.title, "page"),
      technicalDetails: details,
    });
  }

  return evidence;
}

function selectBestEvidence(evidence: PowerEvidence[]): PowerEvidence | null {
  if (!evidence.length) {
    return null;
  }

  const ranked = [...evidence].sort((left, right) => right.trustScore - left.trustScore);
  const best = ranked[0]!;

  const conflictingStrongSource = ranked.find((candidate) => {
    if (candidate === best) {
      return false;
    }

    const closeTrust = candidate.trustScore >= best.trustScore - 12;
    const sameSourceFamily = hostnameOf(candidate.sourceUrl) === hostnameOf(best.sourceUrl);
    const delta = Math.abs(candidate.runningWatts - best.runningWatts);
    const relativeDelta = delta / Math.max(best.runningWatts, 1);
    return closeTrust && !sameSourceFamily && relativeDelta > 0.15 && delta > 150;
  });

  if (conflictingStrongSource && best.trustScore < 96) {
    return null;
  }

  return best;
}

function buildLiveNote(descriptor: PumpDescriptor, evidence: PowerEvidence, startupWatts: number, startupEstimated: boolean): string {
  const sourceHost = hostnameOf(evidence.sourceUrl).replace(/^www\./, "");
  const startupPart = startupEstimated
    ? `Пусковой пик беру с запасом около ${startupWatts} Вт, потому что отдельное пусковое значение на открытой странице не указано.`
    : `Пусковой пик ориентировочно подтвержден около ${startupWatts} Вт.`;

  return [
    `По насосу ${descriptor.label} нашел живые данные в открытом источнике ${sourceHost}: рабочая мощность около ${evidence.runningWatts} Вт.`,
    startupPart,
  ].join(" ");
}

export async function resolvePumpViaLiveWeb(descriptor: PumpDescriptor): Promise<LiveResolvedPumpKnowledge | null> {
  const cacheKey = normalizeLookupText(descriptor.label);
  if (liveLookupCache.has(cacheKey)) {
    return liveLookupCache.get(cacheKey)!;
  }

  try {
    const allEvidence: PowerEvidence[] = [];
    const queries = buildQueries(descriptor);

    for (const query of queries) {
      const results = await searchDuckDuckGo(query);
      for (const result of results.slice(0, 6)) {
        const evidence = await inspectSearchResult(descriptor, result);
        for (const entry of evidence) {
          addEvidence(allEvidence, entry);
        }
      }

      if (allEvidence.some((entry) => entry.trustScore >= 96)) {
        break;
      }
    }

    const best = selectBestEvidence(allEvidence);
    if (!best) {
      liveLookupCache.set(cacheKey, null);
      return null;
    }

    const startupEstimated = best.startupWatts === null;
    const startupWatts = best.startupWatts ?? estimatePumpStartupWatts(best.runningWatts);
    const confidence: "low" | "medium" | "high" =
      best.trustScore >= 96 ? "high" : best.trustScore >= 78 ? "medium" : "low";

    const resolved: LiveResolvedPumpKnowledge = {
      label: descriptor.label,
      brand: descriptor.brand,
      model: descriptor.model,
      runningWatts: best.runningWatts,
      startupWatts,
      confidence,
      note: buildLiveNote(descriptor, best, startupWatts, startupEstimated),
      source: "live_web",
      sourceUrl: best.sourceUrl,
      sourceTitle: best.sourceTitle,
      evidence: unique(allEvidence.slice(0, 4).map((entry) => `${entry.sourceTitle}: ${entry.runningWatts} Вт`)),
      technicalDetails: mergeTechnicalDetails(emptyTechnicalDetails(), best.technicalDetails),
    };

    liveLookupCache.set(cacheKey, resolved);
    return resolved;
  } catch {
    liveLookupCache.set(cacheKey, null);
    return null;
  }
}
