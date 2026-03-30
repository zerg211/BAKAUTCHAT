import fs from "node:fs";
import path from "node:path";
import { buildCatalogIndexItems, buildCatalogStore, type CatalogStore } from "./catalogIndex.js";
import type { CatalogItem, RawCatalogItem } from "./types.js";

const INDEX_FILE_PATH = path.join(process.cwd(), "data", "catalog.index.json");
const NORMALIZED_FILE_PATH = path.join(process.cwd(), "data", "catalog.normalized.json");

function readJsonFile<T>(filePath: string): T {
  const raw = fs.readFileSync(filePath, "utf8");
  return JSON.parse(raw) as T;
}

function loadCatalogItems(): { items: CatalogItem[]; sourceFile: string } {
  if (fs.existsSync(INDEX_FILE_PATH)) {
    const parsed = readJsonFile<unknown>(INDEX_FILE_PATH);
    if (!Array.isArray(parsed)) {
      throw new Error("data/catalog.index.json должен быть массивом");
    }

    return {
      items: parsed as CatalogItem[],
      sourceFile: INDEX_FILE_PATH,
    };
  }

  const parsed = readJsonFile<unknown>(NORMALIZED_FILE_PATH);
  if (!Array.isArray(parsed)) {
    throw new Error("data/catalog.normalized.json должен быть массивом");
  }

  return {
    items: buildCatalogIndexItems(parsed as RawCatalogItem[]),
    sourceFile: NORMALIZED_FILE_PATH,
  };
}

function buildStore(): CatalogStore {
  const { items, sourceFile } = loadCatalogItems();
  return buildCatalogStore(items, sourceFile);
}

export type { CatalogStore };
export const catalogStore = buildStore();
