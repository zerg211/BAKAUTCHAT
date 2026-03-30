import { load } from "cheerio";
import { normalizeText } from "./text.js";
import type { ProductSpec } from "./types.js";

export type ProductPageSnapshot = {
  url: string;
  title: string;
  text: string;
  normalizedText: string;
  specs: ProductSpec[];
  links: Array<{ href: string; text: string }>;
};

const pageCache = new Map<string, ProductPageSnapshot | null>();

function normalizeUrl(rawUrl: string, pageUrl: string): string | null {
  try {
    const url = new URL(rawUrl, pageUrl);
    if (!/^https?:$/i.test(url.protocol)) {
      return null;
    }

    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function compact(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function pushSpec(specs: ProductSpec[], label: string, value: string): void {
  const cleanLabel = compact(label);
  const cleanValue = compact(value);

  if (!cleanLabel || !cleanValue) {
    return;
  }

  const exists = specs.some((spec) => spec.label === cleanLabel && spec.value === cleanValue);
  if (!exists) {
    specs.push({ label: cleanLabel, value: cleanValue });
  }
}

function extractSpecs($: ReturnType<typeof load>): ProductSpec[] {
  const specs: ProductSpec[] = [];

  $("table tr").each((_, element) => {
    const cells = $(element).find("th,td");
    if (cells.length < 2) return;

    const label = $(cells[0]!).text();
    const value = $(cells[1]!).text();
    pushSpec(specs, label, value);
  });

  $("dl").each((_, element) => {
    const terms = $(element).find("dt");
    terms.each((index, term) => {
      const definition = $(element).find("dd").eq(index);
      pushSpec(specs, $(term).text(), definition.text());
    });
  });

  $(".caption-item, [class*='caption-item']").each((_, element) => {
    const label =
      $(element).find(".caption-item__title, [class*='title']").first().text() ||
      $(element).children().first().text();
    const value =
      $(element).find(".caption-item__text, [class*='text']").first().text() ||
      $(element).children().eq(1).text();

    pushSpec(specs, label, value);
  });

  $("[class*='prop'], [class*='feature'], [class*='attribute'], [class*='characteristic']").each((_, element) => {
    const text = compact($(element).text());
    const match = text.match(/^([^:]{2,120}):\s*(.+)$/);
    if (match) {
      pushSpec(specs, match[1]!, match[2]!);
    }
  });

  $("li").each((_, element) => {
    const text = compact($(element).text());
    const match = text.match(/^([^:]{2,120}):\s*(.+)$/);
    if (match) {
      pushSpec(specs, match[1]!, match[2]!);
    }
  });

  return specs;
}

export function extractProductPageSnapshotFromHtml(html: string, url: string): ProductPageSnapshot {
  const $ = load(html);
  const specs = extractSpecs($);
  const links: Array<{ href: string; text: string }> = [];

  $("a[href]").each((_, element) => {
    const href = normalizeUrl($(element).attr("href") || "", url);
    const text = compact($(element).text());
    if (!href) return;
    links.push({ href, text });
  });

  const title =
    compact($("h1").first().text()) ||
    compact($("title").first().text()) ||
    url;

  const text = compact($("body").text());

  return {
    url,
    title,
    text,
    normalizedText: normalizeText(text),
    specs,
    links,
  };
}

export async function fetchProductPageSnapshot(url: string): Promise<ProductPageSnapshot | null> {
  if (pageCache.has(url)) {
    return pageCache.get(url)!;
  }

  try {
    const response = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });

    if (!response.ok) {
      pageCache.set(url, null);
      return null;
    }

    const html = await response.text();
    const snapshot = extractProductPageSnapshotFromHtml(html, url);
    pageCache.set(url, snapshot);
    return snapshot;
  } catch {
    pageCache.set(url, null);
    return null;
  }
}
