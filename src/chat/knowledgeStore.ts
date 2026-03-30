import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CatalogItem, VerifiedSource } from "./types.js";

export type PersistedUsbVerification = {
  status: "confirmed" | "rejected" | "conflicting" | "unknown";
  positiveSources: string[];
  negativeSources: string[];
  checkedAt: string;
};

export type PersistedProductKnowledge = {
  itemId: string;
  itemUrl: string;
  itemName: string;
  updatedAt: string;
  images?: string[];
  usbVerification?: PersistedUsbVerification;
  facts?: Record<string, string | number | boolean | null>;
  factSources?: Record<
    string,
    {
      source: VerifiedSource;
      sourceUrl: string | null;
      verifiedAt: string;
      note?: string;
    }
  >;
  negativeLookups?: Record<
    string,
    {
      checkedAt: string;
      sourceUrl: string | null;
      reason: string;
    }
  >;
};

type KnowledgeFile = {
  products: Record<string, PersistedProductKnowledge>;
};

const knowledgePath = path.resolve(process.cwd(), "data", "productKnowledge.json");
let knowledge: KnowledgeFile | null = null;
let writeChain = Promise.resolve();

async function ensureLoaded(): Promise<KnowledgeFile> {
  if (knowledge) {
    return knowledge;
  }

  try {
    const raw = await readFile(knowledgePath, "utf8");
    knowledge = JSON.parse(raw) as KnowledgeFile;
  } catch {
    knowledge = { products: {} };
  }

  return knowledge;
}

async function persist(): Promise<void> {
  const current = await ensureLoaded();
  await mkdir(path.dirname(knowledgePath), { recursive: true });
  await writeFile(knowledgePath, `${JSON.stringify(current, null, 2)}\n`, "utf8");
}

function schedulePersist(): void {
  writeChain = writeChain.then(() => persist()).catch(() => undefined);
}

export async function getPersistedKnowledge(itemId: string): Promise<PersistedProductKnowledge | null> {
  const current = await ensureLoaded();
  return current.products[itemId] || null;
}

export async function updatePersistedKnowledge(
  item: CatalogItem,
  patch: Partial<Omit<PersistedProductKnowledge, "itemId" | "itemUrl" | "itemName">>,
): Promise<PersistedProductKnowledge> {
  const current = await ensureLoaded();
  const existing = current.products[item.id];

  const next: PersistedProductKnowledge = {
    itemId: item.id,
    itemUrl: item.url,
    itemName: item.name,
    updatedAt: new Date().toISOString(),
    images: patch.images ?? existing?.images,
    usbVerification: patch.usbVerification ?? existing?.usbVerification,
    facts: {
      ...(existing?.facts || {}),
      ...(patch.facts || {}),
    },
    factSources: {
      ...(existing?.factSources || {}),
      ...(patch.factSources || {}),
    },
    negativeLookups: {
      ...(existing?.negativeLookups || {}),
      ...(patch.negativeLookups || {}),
    },
  };

  current.products[item.id] = next;
  schedulePersist();
  await writeChain;
  return next;
}
