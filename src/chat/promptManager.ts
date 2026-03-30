import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PromptName } from "./types.js";

const PROMPT_PATHS: Record<PromptName, string> = {
  base_assistant: "prompts/base_assistant.md",
  router: "prompts/router.md",
  generators: "prompts/generators.md",
  generators_discovery: "prompts/generators_discovery.md",
  generators_qualification: "prompts/generators_qualification.md",
  generators_recommendation: "prompts/generators_recommendation.md",
  generators_objection: "prompts/generators_objection.md",
  generators_closing: "prompts/generators_closing.md",
  compaction: "prompts/compaction.md",
  spare_parts: "prompts/spare_parts.md",
  fallback: "prompts/fallback.md",
};

const cache = new Map<PromptName, string>();

function resolvePromptPath(promptName: PromptName): string {
  return resolve(process.cwd(), PROMPT_PATHS[promptName]);
}

export function getPrompt(promptName: PromptName): string {
  const cached = cache.get(promptName);
  if (cached) {
    return cached;
  }

  const content = readFileSync(resolvePromptPath(promptName), "utf8").trim();
  cache.set(promptName, content);
  return content;
}

export function getPrompts(promptNames: PromptName[]): Array<{ name: PromptName; content: string }> {
  return promptNames.map((name) => ({ name, content: getPrompt(name) }));
}
