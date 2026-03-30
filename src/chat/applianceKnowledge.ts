import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ApplianceTechnicalDetails } from "./applianceWebLookup.js";
import { normalizeText } from "./text.js";

export type PersistedApplianceKnowledge = {
  key: string;
  deviceType: "pump" | "appliance";
  label: string;
  brand: string | null;
  model: string | null;
  aliases: string[];
  runningWatts: number | null;
  startupWatts: number | null;
  confidence: "low" | "medium" | "high";
  source: "local_seed" | "live_web" | "llm";
  note?: string;
  sourceUrl?: string | null;
  sourceTitle?: string | null;
  evidence?: string[];
  technicalDetails?: ApplianceTechnicalDetails;
  updatedAt: string;
};

type ApplianceKnowledgeFile = {
  appliances: Record<string, PersistedApplianceKnowledge>;
};

const knowledgePath = path.resolve(process.cwd(), "data", "applianceKnowledge.json");

let knowledge: ApplianceKnowledgeFile | null = null;
let writeChain = Promise.resolve();

function normalizeAliases(aliases: string[]): string[] {
  const uniqueAliases = new Set<string>();
  for (const alias of aliases) {
    const normalized = normalizeText(alias);
    if (normalized) {
      uniqueAliases.add(normalized);
    }
  }

  return [...uniqueAliases];
}

function mergeTechnicalDetails(
  existing: ApplianceTechnicalDetails | undefined,
  patch: ApplianceTechnicalDetails | undefined,
): ApplianceTechnicalDetails | undefined {
  if (!existing && !patch) {
    return undefined;
  }

  return {
    voltageV: patch?.voltageV ?? existing?.voltageV ?? null,
    flowRateLph: patch?.flowRateLph ?? existing?.flowRateLph ?? null,
    headMeters: patch?.headMeters ?? existing?.headMeters ?? null,
    suctionDepthM: patch?.suctionDepthM ?? existing?.suctionDepthM ?? null,
    pressureBar: patch?.pressureBar ?? existing?.pressureBar ?? null,
    weightKg: patch?.weightKg ?? existing?.weightKg ?? null,
  };
}

async function ensureLoaded(): Promise<ApplianceKnowledgeFile> {
  if (knowledge) {
    return knowledge;
  }

  try {
    const raw = await readFile(knowledgePath, "utf8");
    knowledge = JSON.parse(raw) as ApplianceKnowledgeFile;
  } catch {
    knowledge = { appliances: {} };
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

export function buildApplianceKnowledgeKey(deviceType: "pump" | "appliance", label: string): string {
  return `${deviceType}:${normalizeText(label)}`;
}

export async function resetApplianceKnowledgeCache(): Promise<void> {
  knowledge = null;
  await ensureLoaded();
}

export async function findApplianceKnowledge(
  text: string,
  deviceType?: "pump" | "appliance",
): Promise<PersistedApplianceKnowledge | null> {
  const normalized = normalizeText(text);
  if (!normalized) {
    return null;
  }

  const current = await ensureLoaded();
  const entries = Object.values(current.appliances);

  let best: PersistedApplianceKnowledge | null = null;
  let bestScore = 0;

  for (const entry of entries) {
    if (deviceType && entry.deviceType !== deviceType) {
      continue;
    }

    const aliases = normalizeAliases([entry.label, ...(entry.aliases || [])]);
    let score = 0;

    for (const alias of aliases) {
      if (normalized === alias) {
        score = Math.max(score, 100);
      } else if (normalized.includes(alias) || alias.includes(normalized)) {
        score = Math.max(score, Math.min(alias.length, normalized.length));
      }
    }

    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }

  return bestScore > 0 ? best : null;
}

export async function upsertApplianceKnowledge(
  patch: Omit<PersistedApplianceKnowledge, "key" | "updatedAt"> & { key?: string },
): Promise<PersistedApplianceKnowledge> {
  const current = await ensureLoaded();
  const key = patch.key || buildApplianceKnowledgeKey(patch.deviceType, patch.label);
  const existing = current.appliances[key];

  const next: PersistedApplianceKnowledge = {
    key,
    deviceType: patch.deviceType,
    label: patch.label,
    brand: patch.brand ?? existing?.brand ?? null,
    model: patch.model ?? existing?.model ?? null,
    aliases: normalizeAliases([...(existing?.aliases || []), ...(patch.aliases || []), patch.label]),
    runningWatts: patch.runningWatts ?? existing?.runningWatts ?? null,
    startupWatts: patch.startupWatts ?? existing?.startupWatts ?? null,
    confidence: patch.confidence ?? existing?.confidence ?? "low",
    source: patch.source ?? existing?.source ?? "llm",
    note: patch.note ?? existing?.note,
    sourceUrl: patch.sourceUrl ?? existing?.sourceUrl ?? null,
    sourceTitle: patch.sourceTitle ?? existing?.sourceTitle ?? null,
    evidence: [...new Set([...(existing?.evidence || []), ...(patch.evidence || [])])],
    technicalDetails: mergeTechnicalDetails(existing?.technicalDetails, patch.technicalDetails),
    updatedAt: new Date().toISOString(),
  };

  current.appliances[key] = next;
  schedulePersist();
  await writeChain;
  return next;
}
