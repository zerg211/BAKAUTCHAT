import type { CatalogStore } from "./catalog.js";
import type { CatalogItem, ChatCategory, SessionData } from "./types.js";
import { includesAny, normalizeText, tokenize, unique } from "./text.js";

const MODEL_PREFIX_STOPWORDS = new Set(["a", "i", "v", "vo", "na", "po", "do", "ot", "za", "iz", "s", "u", "k"]);

function compactText(value: string): string {
  return value.replace(/[^a-z0-9]+/g, "");
}

function isMeaningfulModelPrefix(token: string): boolean {
  return !MODEL_PREFIX_STOPWORDS.has(token);
}

function looksLikeMeaningfulModelTerm(term: string): boolean {
  const compact = compactText(term);
  if (!compact || !/[a-z]/.test(compact) || !/\d/.test(compact)) {
    return false;
  }

  const lettersOnly = compact.replace(/[^a-z]/g, "");
  if (lettersOnly.length <= 2 && MODEL_PREFIX_STOPWORDS.has(lettersOnly)) {
    return false;
  }

  return compact.length >= 3;
}

function extractModelTerms(normalized: string): string[] {
  const tokens = normalized.split(" ").filter(Boolean);
  const terms: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const next = tokens[index + 1] || "";
    const nextTwo = tokens[index + 2] || "";

    if (/[a-z]+\d+[a-z0-9-]*/.test(token)) {
      terms.push(token);
    }

    if (/^[a-z]{1,4}$/.test(token) && /^\d{1,4}$/.test(next) && isMeaningfulModelPrefix(token)) {
      terms.push(`${token}${next}`);
      terms.push(`${token} ${next}`);

      if (/^[a-z]{1,6}$/.test(nextTwo) || /^\d{1,4}$/.test(nextTwo)) {
        terms.push(`${token}${next}${nextTwo}`);
        terms.push(`${token} ${next} ${nextTwo}`);
      }
    }

    if (/^[a-z]{3,12}$/.test(token) && /^(?:\d+[a-z]+|[a-z]+\d+)[a-z0-9-]*$/.test(next) && isMeaningfulModelPrefix(token)) {
      terms.push(`${token}${next}`);
      terms.push(`${token} ${next}`);
    }

    if (
      /^[a-z]{1,4}\d{1,4}$/.test(token) &&
      (/^[a-z]{1,6}$/.test(next) || /^\d{1,4}$/.test(next)) &&
      isMeaningfulModelPrefix(token.replace(/\d+/g, ""))
    ) {
      terms.push(`${token}${next}`);
      terms.push(`${token} ${next}`);
    }
  }

  return unique(terms.filter(looksLikeMeaningfulModelTerm));
}

export function detectModelTerms(message: string): string[] {
  return extractModelTerms(normalizeText(message));
}

export function findItemById(store: CatalogStore, id: string): CatalogItem | null {
  return store.items.find((item) => item.id === id) || null;
}

function detectOrdinalIndex(normalized: string): number | null {
  const patterns: Array<{ index: number; expressions: RegExp[] }> = [
    {
      index: 0,
      expressions: [
        /\bperv\w*\b/,
        /\b1\b[^a-z0-9]{0,3}(variant|model|pozici)/,
        /(variant|model|pozici)[^a-z0-9]{0,3}\b1\b/,
      ],
    },
    {
      index: 1,
      expressions: [
        /\bvtor\w*\b/,
        /\b2\b[^a-z0-9]{0,3}(variant|model|pozici)/,
        /(variant|model|pozici)[^a-z0-9]{0,3}\b2\b/,
      ],
    },
    {
      index: 2,
      expressions: [
        /\btret\w*\b/,
        /\b3\b[^a-z0-9]{0,3}(variant|model|pozici)/,
        /(variant|model|pozici)[^a-z0-9]{0,3}\b3\b/,
      ],
    },
  ];

  for (const pattern of patterns) {
    if (pattern.expressions.some((expression) => expression.test(normalized))) {
      return pattern.index;
    }
  }

  return null;
}

export function resolveSessionReferencedItem(
  normalized: string,
  category: ChatCategory,
  session: SessionData,
  store: CatalogStore,
): CatalogItem | null {
  const lastIds = session.categories[category]?.lastRecommendedIds || [];
  const ordinalIndex = detectOrdinalIndex(normalized);

  if (ordinalIndex !== null && lastIds[ordinalIndex]) {
    return findItemById(store, lastIds[ordinalIndex]!);
  }

  if (
    !includesAny(normalized, [
      "eta",
      "etot",
      "eto",
      "u nego",
      "u nee",
      "eta plita",
      "eta model",
      "etot generator",
      "etot rezchik",
      "u etoy modeli",
      "fotku etogo",
      "foto etogo",
      "kartinku etogo",
    ])
  ) {
    return null;
  }

  if (!lastIds.length) {
    return null;
  }

  return findItemById(store, lastIds[0]!);
}

function scoreExplicitItem(item: CatalogItem, modelTerms: string[], queryTokens: string[]): number {
  const compactItem = compactText(item.searchableText);
  const compactTokens = new Set(item.searchableTokens.map(compactText));
  let score = 0;

  for (const term of modelTerms) {
    const compactTerm = compactText(term);
    if (compactTerm && (compactItem.includes(compactTerm) || compactTokens.has(compactTerm))) {
      score += 60;
    } else if (item.searchableText.includes(term)) {
      score += 50;
    }
  }

  for (const token of queryTokens) {
    const compactToken = compactText(token);
    const looksModelLike = /(?:[a-z]+\d+|\d+[a-z]+)/.test(token);
    const tokenMatched =
      item.searchableText.includes(token) ||
      item.searchableTokens.includes(token) ||
      compactItem.includes(compactToken) ||
      compactItem.includes(`g${compactToken}`) ||
      compactTokens.has(compactToken);

    if (tokenMatched) {
      score += looksModelLike ? 24 : token.length >= 6 ? 3 : 2;
    }
  }

  return score;
}

export function resolveExplicitItem(normalized: string, category: ChatCategory, store: CatalogStore): CatalogItem | null {
  const pool = category === "general" ? store.items : store.byChatCategory[category] || [];
  const modelTerms = extractModelTerms(normalized);
  const queryTokens = tokenize(normalized).filter((token) => token.length >= 3);

  let bestItem: CatalogItem | null = null;
  let bestScore = 0;

  for (const item of pool) {
    const score = scoreExplicitItem(item, modelTerms, queryTokens);
    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
    }
  }

  if (!bestItem) {
    return null;
  }

  return modelTerms.length > 0 && bestScore >= 24 ? bestItem : null;
}

export function resolveReferencedCatalogItem(
  message: string,
  category: ChatCategory,
  session: SessionData,
  store: CatalogStore,
): CatalogItem | null {
  const normalized = normalizeText(message);
  return (
    resolveExplicitItem(normalized, category, store) ||
    resolveSessionReferencedItem(normalized, category, session, store)
  );
}
