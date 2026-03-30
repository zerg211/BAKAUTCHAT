import { load } from "cheerio";

type RankedImage = {
  url: string;
  score: number;
};

const ALLOWED_HOSTS = new Set(["bakautprof.ru", "www.bakautprof.ru"]);

const GENERIC_IMAGE_CUES = [
  "logo",
  "favicon",
  "icon",
  "sprite",
  "placeholder",
  "no_photo",
  "no-photo",
  "solar_share",
  "feedback-form-image",
  "image-content/logo",
  "upload/texterra",
  "/local/templates/",
  "/images/pixel",
  "apple-touch",
  "site.webmanifest",
];

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function normalizeProductImageUrl(rawUrl: string, pageUrl: string): string | null {
  try {
    const url = new URL(rawUrl, pageUrl);
    if (!/^https?:$/i.test(url.protocol)) {
      return null;
    }

    if (!ALLOWED_HOSTS.has(url.hostname.toLowerCase())) {
      return null;
    }

    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

export function isRelevantProductImageUrl(url: string): boolean {
  const normalized = url.trim().toLowerCase();

  if (!/\.(jpg|jpeg|png|webp|gif)(?:$|\?)/i.test(normalized)) {
    return false;
  }

  return !GENERIC_IMAGE_CUES.some((cue) => normalized.includes(cue));
}

function scoreProductImageUrl(url: string): number {
  const normalized = url.toLowerCase();
  let score = 0;

  if (normalized.includes("/upload/iblock/")) score += 80;
  if (normalized.includes("/upload/resize_cache/")) score += 75;
  if (normalized.includes("/upload/")) score += 40;
  if (normalized.endsWith(".webp")) score += 8;
  if (normalized.endsWith(".jpg") || normalized.endsWith(".jpeg") || normalized.endsWith(".png")) score += 4;
  if (normalized.includes("catalog")) score += 2;

  return score;
}

function rankProductImages(candidates: RankedImage[]): string[] {
  const bestByUrl = new Map<string, { score: number; order: number }>();

  candidates.forEach((candidate, order) => {
    const current = bestByUrl.get(candidate.url);
    if (!current || candidate.score > current.score || (candidate.score === current.score && order < current.order)) {
      bestByUrl.set(candidate.url, { score: candidate.score, order });
    }
  });

  return [...bestByUrl.entries()]
    .sort((left, right) => {
      if (right[1].score !== left[1].score) {
        return right[1].score - left[1].score;
      }

      return left[1].order - right[1].order;
    })
    .map(([url]) => url);
}

export function sanitizeProductImageUrls(urls: string[], pageUrl: string): string[] {
  const ranked: RankedImage[] = [];

  for (const rawUrl of unique(urls)) {
    const normalized = normalizeProductImageUrl(rawUrl, pageUrl);
    if (!normalized || !isRelevantProductImageUrl(normalized)) {
      continue;
    }

    ranked.push({
      url: normalized,
      score: scoreProductImageUrl(normalized),
    });
  }

  return rankProductImages(ranked);
}

function collectJsonLdImageUrls(payload: unknown, pageUrl: string, bucket: RankedImage[], score: number): void {
  if (!payload) {
    return;
  }

  if (typeof payload === "string") {
    const normalized = normalizeProductImageUrl(payload, pageUrl);
    if (normalized && isRelevantProductImageUrl(normalized)) {
      bucket.push({ url: normalized, score: score + scoreProductImageUrl(normalized) });
    }

    return;
  }

  if (Array.isArray(payload)) {
    for (const entry of payload) {
      collectJsonLdImageUrls(entry, pageUrl, bucket, score);
    }

    return;
  }

  if (typeof payload !== "object") {
    return;
  }

  const record = payload as Record<string, unknown>;

  if (record.image) {
    collectJsonLdImageUrls(record.image, pageUrl, bucket, score);
  }

  for (const value of Object.values(record)) {
    if (value && typeof value === "object") {
      collectJsonLdImageUrls(value, pageUrl, bucket, score - 5);
    }
  }
}

function pushSelectorImages(
  $: ReturnType<typeof load>,
  pageUrl: string,
  selector: string,
  bucket: RankedImage[],
  score: number,
): void {
  $(selector).each((_, element) => {
    const src = $(element).attr("src") || $(element).attr("data-src") || $(element).attr("data-lazy");
    const normalized = src ? normalizeProductImageUrl(src, pageUrl) : null;
    if (normalized && isRelevantProductImageUrl(normalized)) {
      bucket.push({ url: normalized, score: score + scoreProductImageUrl(normalized) });
    }
  });
}

export function extractCandidateProductImagesFromHtml(html: string, pageUrl: string): string[] {
  const $ = load(html);
  const candidates: RankedImage[] = [];

  pushSelectorImages(
    $,
    pageUrl,
    "img[itemprop='image'], [class*='gallery'] img, [class*='slider'] img, [class*='swiper'] img, .product-detail img, .catalog-detail img, [data-fancybox] img",
    candidates,
    140,
  );
  pushSelectorImages($, pageUrl, ".card__main-slider-slide-image, .product-card__image img, .detail-slider img", candidates, 135);
  pushSelectorImages($, pageUrl, "img", candidates, 70);

  $("a[href]").each((_, element) => {
    const href = $(element).attr("href");
    const normalized = href ? normalizeProductImageUrl(href, pageUrl) : null;
    if (normalized && isRelevantProductImageUrl(normalized)) {
      candidates.push({ url: normalized, score: 120 + scoreProductImageUrl(normalized) });
    }
  });

  $("meta[property='og:image'], meta[name='twitter:image'], link[rel='image_src']").each((_, element) => {
    const value = $(element).attr("content") || $(element).attr("href");
    const normalized = value ? normalizeProductImageUrl(value, pageUrl) : null;
    if (normalized && isRelevantProductImageUrl(normalized)) {
      candidates.push({ url: normalized, score: 110 + scoreProductImageUrl(normalized) });
    }
  });

  $("[style*='background-image']").each((_, element) => {
    const style = $(element).attr("style") || "";
    const matches = [...style.matchAll(/url\((['"]?)(.*?)\1\)/gi)];
    for (const match of matches) {
      const normalized = normalizeProductImageUrl(match[2] || "", pageUrl);
      if (normalized && isRelevantProductImageUrl(normalized)) {
        candidates.push({ url: normalized, score: 95 + scoreProductImageUrl(normalized) });
      }
    }
  });

  $("script[type='application/ld+json']").each((_, element) => {
    const raw = compact($(element).contents().text());
    if (!raw) {
      return;
    }

    try {
      const parsed = JSON.parse(raw);
      collectJsonLdImageUrls(parsed, pageUrl, candidates, 115);
    } catch {
      // Ignore broken JSON-LD.
    }
  });

  for (const match of html.matchAll(/(?:href|src)=["']([^"'?#]+\.(?:jpg|jpeg|png|webp|gif)(?:\?[^"']*)?)["']/gi)) {
    const normalized = normalizeProductImageUrl(match[1] || "", pageUrl);
    if (normalized && isRelevantProductImageUrl(normalized)) {
      candidates.push({ url: normalized, score: 60 + scoreProductImageUrl(normalized) });
    }
  }

  return rankProductImages(candidates).slice(0, 8);
}
