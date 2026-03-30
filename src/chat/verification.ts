import { load } from "cheerio";
import { getPersistedKnowledge, updatePersistedKnowledge } from "./knowledgeStore.js";
import type { CatalogItem, SearchCandidate, SearchCriteria } from "./types.js";
import { detectModelTerms } from "./references.js";
import { fetchProductPageSnapshot } from "./productPage.js";
import { includesAny, normalizeText, unique } from "./text.js";

type UsbVerificationStatus = "confirmed" | "rejected" | "conflicting" | "unknown";

type UsbVerification = {
  status: UsbVerificationStatus;
  positiveSources: string[];
  negativeSources: string[];
};

type SearchSnippet = {
  url: string;
  title: string;
  snippet: string;
};

const usbVerificationCache = new Map<string, UsbVerification>();
const externalPageCache = new Map<string, string | null>();
const searchCache = new Map<string, SearchSnippet[]>();

function buildModelNeedles(item: CatalogItem): string[] {
  const normalizedName = normalizeText(item.name);
  const terms = detectModelTerms(item.name);
  const digits = normalizedName.match(/\b\d{2,6}[a-z0-9-]*\b/g) || [];
  const brandedBits = normalizedName
    .split(" ")
    .filter((token) => token.length >= 3)
    .filter((token) => /[a-z]/.test(token))
    .slice(0, 6);

  return unique([...terms, ...digits, ...brandedBits]).filter(Boolean);
}

function buildCandidateFamilyKey(item: CatalogItem): string {
  const modelTerms = detectModelTerms(item.name)
    .map((term) => term.replace(/\s+/g, ""))
    .filter((term) => /[a-z]+\d+|\d+[a-z]+/.test(term));

  if (modelTerms.length > 0) {
    return modelTerms[0]!;
  }

  return normalizeText(item.name)
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(english|socket|plug|komplekt|комплект)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sourceMentionsModel(text: string, needles: string[]): boolean {
  const normalized = normalizeText(text);

  if (!normalized) {
    return false;
  }

  const strongTerms = needles.filter((needle) => /[a-z]+\d+|\d+[a-z]+/.test(needle) || /\d{3,}/.test(needle));
  if (strongTerms.length > 0 && strongTerms.some((needle) => normalized.includes(needle))) {
    return true;
  }

  const overlap = needles.filter((needle) => needle.length >= 3 && normalized.includes(needle)).length;
  return overlap >= 2;
}

function evaluateUsbSignals(rawText: string): { positive: boolean; negative: boolean } {
  const text = normalizeText(rawText);

  if (!text.includes("usb")) {
    return { positive: false, negative: false };
  }

  const negative =
    includesAny(text, [
      "usb 5v net",
      "usb net",
      "vyhod usb net",
      "razem usb net",
      "usb otsutstvuet",
      "vyhod usb otsutstvuet",
      "usb 5v net",
      "port usb net",
      "usb netu",
    ]) ||
    /usb[^.\n]{0,30}\bnet\b/.test(text) ||
    /\bnet\b[^.\n]{0,20}usb/.test(text);

  const positive =
    includesAny(text, [
      "usb vyhod",
      "vyhod usb",
      "port usb",
      "usb port",
      "usb 5v est",
      "razem usb",
      "osnashchen 1 usb",
      "osnashchena 1 usb",
      "osnashchen usb",
      "est usb",
      "1 usb vyhod",
      "2 usb vyhoda",
      "5v usb",
    ]) ||
    /usb[^.\n]{0,35}\best\b/.test(text) ||
    /\best\b[^.\n]{0,25}usb/.test(text);

  return { positive, negative };
}

function mergeVerification(
  current: UsbVerification,
  next: { positive: boolean; negative: boolean; source: string },
): UsbVerification {
  const positiveSources = next.positive ? unique([...current.positiveSources, next.source]) : current.positiveSources;
  const negativeSources = next.negative ? unique([...current.negativeSources, next.source]) : current.negativeSources;

  const status: UsbVerificationStatus =
    positiveSources.length > 0 && negativeSources.length > 0
      ? "conflicting"
      : positiveSources.length > 0
        ? "confirmed"
        : negativeSources.length > 0
          ? "rejected"
          : "unknown";

  return {
    status,
    positiveSources,
    negativeSources,
  };
}

async function fetchText(url: string): Promise<string | null> {
  if (externalPageCache.has(url)) {
    return externalPageCache.get(url)!;
  }

  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });

    if (!response.ok) {
      externalPageCache.set(url, null);
      return null;
    }

    const html = await response.text();
    const $ = load(html);
    const text = $("body").text().replace(/\s+/g, " ").trim();
    externalPageCache.set(url, text || null);
    return text || null;
  } catch {
    externalPageCache.set(url, null);
    return null;
  }
}

function normalizeSearchResultUrl(rawUrl: string): string | null {
  try {
    const direct = new URL(rawUrl);
    if (direct.hostname.includes("duckduckgo.com")) {
      const wrapped = direct.searchParams.get("uddg");
      if (wrapped) {
        return decodeURIComponent(wrapped);
      }
    }

    return direct.toString();
  } catch {
    return null;
  }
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
      const title = $(element).find(".result__title").text().replace(/\s+/g, " ").trim();
      const href = $(element).find(".result__title a, .result__url").attr("href") || "";
      const snippet = $(element).find(".result__snippet").text().replace(/\s+/g, " ").trim();
      const normalizedUrl = normalizeSearchResultUrl(href);

      if (!normalizedUrl || !title) {
        return;
      }

      results.push({
        url: normalizedUrl,
        title,
        snippet,
      });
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

function isUsefulLinkedUrl(url: string, item: CatalogItem): boolean {
  const normalized = normalizeText(url);
  const modelNeedles = buildModelNeedles(item);

  if (!/^https?:\/\//i.test(url)) {
    return false;
  }

  if (includesAny(normalized, ["jpg", "jpeg", "png", "webp", "gif"])) {
    return false;
  }

  if (includesAny(normalized, ["mailto", "tel", "whatsapp", "telegram"])) {
    return false;
  }

  return sourceMentionsModel(normalized, modelNeedles) || includesAny(normalized, ["manual", "instruk", "catalog", "product"]);
}

async function inspectExternalSources(item: CatalogItem, verification: UsbVerification): Promise<UsbVerification> {
  const snapshot = await fetchProductPageSnapshot(item.url);
  if (!snapshot) {
    return verification;
  }

  let current = verification;

  for (const link of snapshot.links.filter((entry) => isUsefulLinkedUrl(entry.href, item)).slice(0, 4)) {
    const text = await fetchText(link.href);
    if (!text || !sourceMentionsModel(`${link.text} ${text}`, buildModelNeedles(item))) {
      continue;
    }

    const usbSignals = evaluateUsbSignals(text);
    if (!usbSignals.positive && !usbSignals.negative) {
      continue;
    }

    current = mergeVerification(current, {
      ...usbSignals,
      source: link.href,
    });
  }

  const queries = [
    `${item.name} usb`,
    `${item.name} "usb 5v"`,
    `${item.name} "vyhod usb"`,
  ];

  for (const query of queries) {
    const results = await searchDuckDuckGo(query);

    for (const result of results.slice(0, 5)) {
      if (!sourceMentionsModel(`${result.title} ${result.snippet} ${result.url}`, buildModelNeedles(item))) {
        continue;
      }

      const snippetSignals = evaluateUsbSignals(`${result.title} ${result.snippet}`);
      if (snippetSignals.positive || snippetSignals.negative) {
        current = mergeVerification(current, {
          ...snippetSignals,
          source: result.url,
        });
      }

      if (current.status === "conflicting") {
        continue;
      }

      const pageText = await fetchText(result.url);
      if (!pageText || !sourceMentionsModel(`${result.title} ${pageText}`, buildModelNeedles(item))) {
        continue;
      }

      const pageSignals = evaluateUsbSignals(pageText);
      if (!pageSignals.positive && !pageSignals.negative) {
        continue;
      }

      current = mergeVerification(current, {
        ...pageSignals,
        source: result.url,
      });
    }
  }

  return current;
}

export async function verifyUsbSupport(item: CatalogItem): Promise<UsbVerification> {
  if (usbVerificationCache.has(item.id)) {
    return usbVerificationCache.get(item.id)!;
  }

  const persisted = await getPersistedKnowledge(item.id);
  if (persisted?.usbVerification) {
    const stored: UsbVerification = {
      status: persisted.usbVerification.status,
      positiveSources: persisted.usbVerification.positiveSources,
      negativeSources: persisted.usbVerification.negativeSources,
    };
    usbVerificationCache.set(item.id, stored);
    return stored;
  }

  const snapshot = await fetchProductPageSnapshot(item.url);
  let verification: UsbVerification = {
    status: "unknown",
    positiveSources: [],
    negativeSources: [],
  };

  if (snapshot) {
    const specsText = snapshot.specs.map((spec) => `${spec.label}: ${spec.value}`).join(" ");
    const pageSignals = evaluateUsbSignals(`${snapshot.title} ${specsText} ${snapshot.text}`);

    verification = mergeVerification(verification, {
      ...pageSignals,
      source: item.url,
    });
  }

  if (verification.status === "unknown") {
    verification = await inspectExternalSources(item, verification);
  }

  usbVerificationCache.set(item.id, verification);
  await updatePersistedKnowledge(item, {
    usbVerification: {
      status: verification.status,
      positiveSources: verification.positiveSources,
      negativeSources: verification.negativeSources,
      checkedAt: new Date().toISOString(),
    },
    facts: {
      powerKw: item.powerKw,
      fuel: item.fuel,
      inverter: item.inverter,
      phases: item.phases,
      weightKg: item.weightKg,
    },
  });
  return verification;
}

export async function pickVerifiedUsbCandidates(
  candidates: SearchCandidate[],
  criteria: SearchCriteria,
): Promise<SearchCandidate[]> {
  if (criteria.needsUsbOutput !== true) {
    return candidates;
  }

  const confirmed: SearchCandidate[] = [];
  const seenFamilies = new Set<string>();

  for (const candidate of candidates.slice(0, 20)) {
    const verification = await verifyUsbSupport(candidate.item);
    if (verification.status === "confirmed" && verification.negativeSources.length === 0) {
      const familyKey = buildCandidateFamilyKey(candidate.item);
      if (seenFamilies.has(familyKey)) {
        continue;
      }

      seenFamilies.add(familyKey);
      confirmed.push(candidate);
    }
  }

  return confirmed;
}
