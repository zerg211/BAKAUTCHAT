import { companyKnowledge } from "../../data/companyKnowledge.js";
import { CATEGORY_GUIDES } from "./guides.js";
import { getPrompts } from "./promptManager.js";
import { buildStructuredStateFromReplyContext } from "./router.js";
import { normalizeText, toPrettyPrice } from "./text.js";
import type { ReplyContext, StructuredConversationState } from "./types.js";

export type ContextPacket = {
  structuredState: StructuredConversationState;
  activePromptNames: string[];
  systemPrompt: string;
  userPrompt: string;
};

function buildHistoryBlock(context: ReplyContext): string {
  return context.session.history
    .slice(-8)
    .map((message) => `${message.role === "user" ? "Клиент" : "Консультант"}: ${message.content}`)
    .join("\n");
}

function hasRecentRepeatedUserRequest(context: ReplyContext): boolean {
  const normalizedQuery = normalizeText(context.query);
  const recentUserMessages = context.session.history
    .slice(-8)
    .filter((entry) => entry.role === "user")
    .map((entry) => normalizeText(entry.content));

  return recentUserMessages.some((message) => message === normalizedQuery);
}

function buildCatalogBlock(context: ReplyContext): string {
  const candidates =
    context.result.items.length > 0
      ? context.result.items
      : context.result.closestItems;

  return candidates
    .slice(0, 6)
    .map((candidate) => {
      const item = candidate.item;
      return [
        item.name,
        item.brand || "",
        item.categoryNormalized || "",
        item.powerKw !== null ? `${item.powerKw} кВт` : "",
        item.weightKg !== null ? `${item.weightKg} кг` : "",
        item.fuel || "",
        toPrettyPrice(item.priceValue, item.priceText) || "",
        item.url,
      ]
        .filter(Boolean)
        .join(" | ");
    })
    .join("\n");
}

function buildGuideBlock(context: ReplyContext): string {
  const guide = CATEGORY_GUIDES[context.category];
  if (!guide) {
    return "";
  }

  return [
    `Guide summary: ${guide.summary}`,
    guide.factors.length ? `Key factors:\n- ${guide.factors.join("\n- ")}` : "",
    guide.quickAnswers.length ? `Quick answers:\n- ${guide.quickAnswers.join("\n- ")}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function stringifyFacts(state: StructuredConversationState): string {
  const entries = Object.entries(state.extractedFacts).filter(([, value]) => {
    if (Array.isArray(value)) return value.length > 0;
    return value !== null && value !== undefined && value !== "";
  });

  return entries.length
    ? entries
        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`)
        .join("\n")
    : "нет извлеченных фактов";
}

export function buildLlmContextPacket(context: ReplyContext): ContextPacket {
  const structuredState = context.session.structured.conversationSummary
    ? context.session.structured
    : buildStructuredStateFromReplyContext(context);
  const prompts = getPrompts(structuredState.activePrompts);
  const promptSections = prompts.map((prompt) => `## Prompt: ${prompt.name}\n${prompt.content}`);
  const catalogBlock = buildCatalogBlock(context);
  const historyBlock = buildHistoryBlock(context);
  const guideBlock = buildGuideBlock(context);

  return {
    structuredState,
    activePromptNames: structuredState.activePrompts,
    systemPrompt: [
      ...promptSections,
      "## Business Knowledge",
      companyKnowledge,
      guideBlock ? `## Category Guide\n${guideBlock}` : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
    userPrompt: [
      `Structured domain: ${structuredState.domain}`,
      `Structured intent: ${structuredState.intent}`,
      `Structured stage: ${structuredState.stage}`,
      `Selected prompt: ${structuredState.selectedPrompt}`,
      `Next best action: ${structuredState.nextBestAction}`,
      `Conversation summary: ${structuredState.conversationSummary || "нет"}`,
      `Extracted facts:\n${stringifyFacts(structuredState)}`,
      `Missing facts: ${structuredState.missingFacts.join(", ") || "нет"}`,
      `Uncertainty flags: ${structuredState.uncertaintyFlags.join(", ") || "нет"}`,
      `Criteria summary: ${context.result.criteriaSummary.join(", ") || "не выделены"}`,
      `Repeated recent user request: ${hasRecentRepeatedUserRequest(context) ? "да" : "нет"}`,
      "Если запрос повторяется, дай прямой ответ на текущий вопрос. Не используй предыдущий шаблонный обзор, не повторяй одно и то же объяснение и не предлагай новый короткий список моделей без учёта контекста.",
      `Dialogue history:\n${historyBlock || "истории нет"}`,
      `Relevant catalog snippets:\n${catalogBlock || "товары пока не подобраны"}`,
      `Current user message: ${context.query}`,
      "Ответь по сути текущего шага. Не спорь, не фантазируй, не подменяй прямой ответ общими фразами. Если нужно уточнение, задай один лучший следующий вопрос.",
    ].join("\n\n"),
  };
}

export function buildPolishContextPacket(context: ReplyContext, draftReply: string): ContextPacket {
  const structuredState = context.session.structured.conversationSummary
    ? context.session.structured
    : buildStructuredStateFromReplyContext(context);
  const prompts = getPrompts(structuredState.activePrompts);
  const promptSections = prompts.map((prompt) => `## Prompt: ${prompt.name}\n${prompt.content}`);
  const selectedItems = context.result.items
    .map((candidate) => {
      const item = candidate.item;
      return `${item.name} | ${item.url} | ${toPrettyPrice(item.priceValue, item.priceText) || "цена не указана"}`;
    })
    .join("\n");
  const previousAssistantReply =
    [...context.session.history].reverse().find((message) => message.role === "assistant")?.content || "";

  return {
    structuredState,
    activePromptNames: structuredState.activePrompts,
    systemPrompt: [
      ...promptSections,
      "## Editing Task",
      "Перепиши готовый ответ живо и по-человечески, но не меняй факты, числа, модели, ссылки и коммерческий смысл.",
      "Сохраняй контекст диалога, не повторяйся и не добавляй новые товары от себя.",
    ].join("\n\n"),
    userPrompt: [
      `Conversation summary: ${structuredState.conversationSummary || "нет"}`,
      `Previous assistant reply: ${previousAssistantReply || "нет"}`,
      `Selected items:\n${selectedItems || "нет"}`,
      `Draft reply:\n${draftReply}`,
      "Отредактируй только стиль и структуру. Смысл и факты менять нельзя.",
    ].join("\n\n"),
  };
}

