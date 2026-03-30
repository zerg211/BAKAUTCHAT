import fs from "node:fs/promises";
import path from "node:path";
import { buildCatalogIndexItems, buildCatalogStore } from "../src/chat/catalogIndex.js";
import type { RawCatalogItem } from "../src/chat/types.js";

async function main() {
  const inputPath = path.join(process.cwd(), "data", "catalog.normalized.json");
  const outputPath = path.join(process.cwd(), "data", "catalog.index.json");

  const raw = await fs.readFile(inputPath, "utf-8");
  const parsed = JSON.parse(raw) as RawCatalogItem[];

  const items = buildCatalogIndexItems(parsed);
  const store = buildCatalogStore(items, inputPath);

  await fs.writeFile(outputPath, JSON.stringify(items, null, 2), "utf-8");

  console.log(`Построен единый индекс каталога: ${items.length} товаров`);
  console.log(`Категории: ${Object.entries(store.meta.categoryCounts)
    .map(([key, count]) => `${key}=${count}`)
    .join(", ")}`);
  console.log(`Файл: ${outputPath}`);
}

main().catch((error) => {
  console.error("Ошибка построения единого индексного слоя каталога:", error);
  process.exit(1);
});
