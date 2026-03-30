import { load } from "cheerio";
import type { CatalogStore } from "./catalog.js";
import { getModelSpecificImageUrls, getPreferredCatalogItemImages } from "./catalogImageHeuristics.js";
import { getPersistedKnowledge, updatePersistedKnowledge } from "./knowledgeStore.js";
import { extractCandidateProductImagesFromHtml, sanitizeProductImageUrls } from "./productImages.js";
import { detectModelTerms, resolveReferencedCatalogItem } from "./references.js";
import { searchCatalog } from "./retrieval.js";
import type { CatalogItem, ChatCategory, ChatImageAttachment, SearchCriteria, SessionData } from "./types.js";
import { includesAny, normalizeText, unique } from "./text.js";

type ImageReplyContext = {
  message: string;
  category: ChatCategory;
  criteria: SearchCriteria;
  session: SessionData;
  store: CatalogStore;
};

type ImageReplyResolution = {
  reply: string;
  itemIds: string[];
  images: ChatImageAttachment[];
};

type ImageEntity = {
  id: string;
  name: string;
  url: string;
  images: string[];
};

const imageCache = new Map<string, string[]>();
let sitemapUrlsPromise: Promise<string[]> | null = null;

function compactText(value: string): string {
  return value.replace(/[^a-z0-9]+/g, "");
}

function normalizeCatalogPageUrl(rawUrl: string, baseUrl: string): string | null {
  try {
    const url = new URL(rawUrl, baseUrl);
    if (!/^https?:$/i.test(url.protocol)) {
      return null;
    }

    const host = url.hostname.toLowerCase();
    if (host !== "bakautprof.ru" && host !== "www.bakautprof.ru") {
      return null;
    }

    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

async function extractImagesFromUrl(pageUrl: string): Promise<string[]> {
  if (imageCache.has(pageUrl)) {
    return imageCache.get(pageUrl)!;
  }

  try {
    const response = await fetch(pageUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });

    if (!response.ok) {
      imageCache.set(pageUrl, []);
      return [];
    }

    const html = await response.text();
    const resolved = extractCandidateProductImagesFromHtml(html, pageUrl).slice(0, 6);
    imageCache.set(pageUrl, resolved);
    return resolved;
  } catch {
    imageCache.set(pageUrl, []);
    return [];
  }
}

export async function fetchProductImages(item: CatalogItem): Promise<string[]> {
  const persisted = await getPersistedKnowledge(item.id);
  const catalogImages = sanitizeProductImageUrls(item.images || [], item.url);
  const specificCatalogImages = getPreferredCatalogItemImages(item);

  if (specificCatalogImages.length > 0 && getModelSpecificImageUrls(catalogImages).length > 0) {
    if (persisted?.images?.join("|") !== specificCatalogImages.join("|")) {
      await updatePersistedKnowledge(item, { images: specificCatalogImages });
    }
    return specificCatalogImages;
  }

  const persistedImages = sanitizeProductImageUrls(persisted?.images || [], item.url);
  const specificPersistedImages = getModelSpecificImageUrls(persistedImages);
  if (specificPersistedImages.length) {
    if (persisted?.images?.join("|") !== specificPersistedImages.join("|")) {
      await updatePersistedKnowledge(item, { images: specificPersistedImages });
    }
    return specificPersistedImages;
  }

  const liveImages = await extractImagesFromUrl(item.url);
  const specificLiveImages = getModelSpecificImageUrls(liveImages);
  if (specificLiveImages.length) {
    await updatePersistedKnowledge(item, { images: specificLiveImages });
    return specificLiveImages;
  }

  if (liveImages.length) {
    await updatePersistedKnowledge(item, { images: liveImages });
    return liveImages;
  }

  if (persistedImages.length) {
    return persistedImages;
  }

  return specificCatalogImages.length ? specificCatalogImages : catalogImages;
}

function isImageRequest(message: string): boolean {
  const normalized = normalizeText(message);

  return includesAny(normalized, [
    "foto",
    "fotograf",
    "kartink",
    "izobrazhen",
    "photo",
    "image",
    "pic",
    "prishli foto",
    "pokazhi foto",
    "pokazhi kartinku",
    "prishely foto",
  ]);
}

function mapItemsToAttachments(items: ImageEntity[]): ChatImageAttachment[] {
  const attachments: ChatImageAttachment[] = [];

  for (const item of items) {
    for (const url of item.images.slice(0, 2)) {
      attachments.push({
        url,
        alt: item.name,
        itemName: item.name,
        itemUrl: item.url,
      });
    }
  }

  return attachments.slice(0, 6);
}

function buildImageReply(items: ImageEntity[], attachments: ChatImageAttachment[]): string {
  if (attachments.length === 0) {
    if (items.length === 1) {
      return `Карточку ${items[0]!.name} нашёл, но фото на странице сейчас не удалось подтянуть. Могу дать ссылку на товар: ${items[0]!.url}`;
    }

    return "Нашёл подходящие товары, но фото со страниц сейчас не удалось подтянуть. Могу сразу дать ссылки на карточки или показать конкретные модели.";
  }

  if (items.length === 1) {
    return `Присылаю фото ${items[0]!.name}.`;
  }

  return "Показываю фото подходящих вариантов из каталога.";
}

function splitModelTerm(term: string): { letters: string; digits: string } {
  const compact = compactText(term);
  const letters = compact.replace(/\d+/g, "");
  const digits = compact.replace(/\D+/g, "");
  return { letters, digits };
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));

  for (let i = 0; i <= a.length; i += 1) dp[i]![0] = i;
  for (let j = 0; j <= b.length; j += 1) dp[0]![j] = j;

  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost,
      );
    }
  }

  return dp[a.length]![b.length]!;
}

async function loadSitemapUrls(): Promise<string[]> {
  if (sitemapUrlsPromise) {
    return sitemapUrlsPromise;
  }

  sitemapUrlsPromise = (async () => {
    const response = await fetch("https://bakautprof.ru/sitemap.xml", {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "application/xml,text/xml;q=0.9,*/*;q=0.8",
      },
    });

    const indexXml = await response.text();
    const sitemapUrls = [...indexXml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]!);
    const productUrls: string[] = [];

    for (const sitemapUrl of sitemapUrls) {
      const sitemapResponse = await fetch(sitemapUrl, {
        headers: {
          "User-Agent": "Mozilla/5.0",
          Accept: "application/xml,text/xml;q=0.9,*/*;q=0.8",
        },
      });

      const xml = await sitemapResponse.text();
      const urls = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]!);

      for (const url of urls) {
        if (url.includes("/catalog/") && !url.includes("/raskhodniki/")) {
          productUrls.push(url);
        }
      }
    }

    return unique(productUrls);
  })();

  return sitemapUrlsPromise;
}

function scoreLiveUrl(url: string, modelTerms: string[]): number {
  const compactUrl = compactText(url);
  let bestScore = 0;

  for (const term of modelTerms) {
    const compactTerm = compactText(term);
    const { letters, digits } = splitModelTerm(term);

    if (!compactTerm) {
      continue;
    }

    if (compactUrl.includes(compactTerm)) {
      bestScore = Math.max(bestScore, 100);
      continue;
    }

    if (digits && compactUrl.includes(digits)) {
      const urlTokens = normalizeText(url).split(" ").filter(Boolean);
      const combinedTokens = [...urlTokens];

      for (let index = 0; index < urlTokens.length - 1; index += 1) {
        const current = urlTokens[index]!;
        const next = urlTokens[index + 1]!;
        if (/^[a-z]{1,8}$/.test(current) && /^\d{2,6}[a-z0-9]*$/.test(next)) {
          combinedTokens.push(`${current}${next}`);
        }
      }

      for (const token of combinedTokens) {
        const tokenParts = splitModelTerm(token);
        if (!tokenParts.digits || tokenParts.digits !== digits || !tokenParts.letters || !letters) {
          continue;
        }

        const distance = levenshtein(tokenParts.letters, letters);
        if (distance <= 1) {
          bestScore = Math.max(bestScore, 85 - distance * 10);
        }
      }
    }
  }

  return bestScore;
}

async function fetchLiveItem(url: string): Promise<ImageEntity | null> {
  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });

    if (!response.ok) {
      return null;
    }

    const html = await response.text();
    const $ = load(html);
    const title =
      $("h1").first().text().replace(/\s+/g, " ").trim() ||
      $("title").first().text().replace(/\s+/g, " ").trim() ||
      url;
    const images = await extractImagesFromUrl(url);

    return {
      id: url,
      name: title,
      url,
      images,
    };
  } catch {
    return null;
  }
}

function isUsefulLiveItemName(name: string, modelTerms: string[]): boolean {
  const normalized = normalizeText(name);
  if (!normalized || normalized === "vibroplity v moskve") {
    return false;
  }

  return modelTerms.some((term) => scoreLiveUrl(normalized, [term]) >= 75);
}

function extractCategoryRoot(url: string): string | null {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length >= 2 && parts[0] === "catalog") {
      return `${parsed.origin}/catalog/${parts[1]}/`;
    }
  } catch {
    // noop
  }

  return null;
}

async function findListingCandidateUrl(categoryRoot: string, modelTerms: string[]): Promise<string | null> {
  let bestUrl = "";
  let bestScore = 0;

  for (let page = 1; page <= 20; page += 1) {
    const url = `${categoryRoot}?PAGEN_1=${page}`;

    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      });

      if (!response.ok) {
        continue;
      }

      const html = await response.text();
      const $ = load(html);
      $("a[href]").each((_, element) => {
        const href = $(element).attr("href") || "";
        const text = $(element).text().replace(/\s+/g, " ").trim();
        if (!href.includes("/catalog/")) {
          return;
        }

        const absoluteUrl = normalizeCatalogPageUrl(href, categoryRoot);
        if (!absoluteUrl || absoluteUrl.includes("/raskhodniki/")) {
          return;
        }

        const score = Math.max(scoreLiveUrl(absoluteUrl, modelTerms), scoreLiveUrl(text, modelTerms));
        if (score > bestScore) {
          bestScore = score;
          bestUrl = absoluteUrl;
        }
      });
    } catch {
      // noop
    }
  }

  return bestScore >= 75 ? bestUrl : null;
}

async function resolveLiveSiteItemByModel(modelTerms: string[]): Promise<ImageEntity | null> {
  const urls = await loadSitemapUrls();
  let bestUrl = "";
  let bestScore = 0;

  for (const url of urls) {
    const score = scoreLiveUrl(url, modelTerms);
    if (score > bestScore) {
      bestScore = score;
      bestUrl = url;
    }
  }

  if (!bestUrl || bestScore < 75) {
    return null;
  }

  let liveItem = await fetchLiveItem(bestUrl);

  if (liveItem && isUsefulLiveItemName(liveItem.name, modelTerms)) {
    return liveItem;
  }

  const categoryRoot = extractCategoryRoot(bestUrl);
  if (!categoryRoot) {
    return liveItem;
  }

  const listingUrl = await findListingCandidateUrl(categoryRoot, modelTerms);
  if (!listingUrl) {
    return liveItem;
  }

  liveItem = await fetchLiveItem(listingUrl);
  return liveItem;
}

export async function resolveImageReply(context: ImageReplyContext): Promise<ImageReplyResolution | null> {
  if (!isImageRequest(context.message)) {
    return null;
  }

  const modelTerms = detectModelTerms(context.message);
  const referencedItem = resolveReferencedCatalogItem(context.message, context.category, context.session, context.store);

  let items: ImageEntity[] = [];
  let itemIds: string[] = [];

  if (referencedItem) {
    items = [
      {
        id: referencedItem.id,
        name: referencedItem.name,
        url: referencedItem.url,
        images: await fetchProductImages(referencedItem),
      },
    ];
    itemIds = [referencedItem.id];
  } else if (modelTerms.length > 0) {
    const liveItem = await resolveLiveSiteItemByModel(modelTerms);

    if (!liveItem) {
      const modelLabel = modelTerms[0] || context.message.trim();
      return {
        reply: `Не вижу на сайте точного совпадения по модели "${modelLabel}". Если хотите, пришлите название чуть точнее или ссылку на товар, и я подтяну именно его фото.`,
        itemIds: [],
        images: [],
      };
    }

    items = [liveItem];
  } else {
    const result = searchCatalog({
      category: context.category,
      criteria: context.criteria,
      query: context.message,
      session: context.session,
      store: context.store,
    });

    const selectedItems = (result.items.length > 0 ? result.items : result.closestItems)
      .map((candidate) => candidate.item)
      .slice(0, 3);

    items = await Promise.all(
      selectedItems.map(async (item) => ({
        id: item.id,
        name: item.name,
        url: item.url,
        images: await fetchProductImages(item),
      })),
    );
    itemIds = selectedItems.map((item) => item.id);
  }

  if (items.length === 0) {
    return null;
  }

  const attachments = mapItemsToAttachments(items);

  return {
    reply: buildImageReply(items, attachments),
    itemIds,
    images: attachments,
  };
}
