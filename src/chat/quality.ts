import { includesAny, normalizeText } from "./text.js";
import type { ReplyContext, StructuredConversationState } from "./types.js";

type PostResponseQualityInput = {
  reply: string;
  fallbackReply: string;
  context: ReplyContext;
  structuredState: StructuredConversationState;
};

type PostResponseQualityResult = {
  accepted: boolean;
  reply: string;
  issues: string[];
};

function looksLikeRecommendation(text: string): boolean {
  const normalized = normalizeText(text);
  return (
    text.includes("https://") ||
    /(^|\n)\d+\./.test(text) ||
    includesAny(normalized, ["pokazyvayu podhodyashchie varianty", "iz kataloga", "kartochk", "model"])
  );
}

function hasNextStep(text: string): boolean {
  const normalized = normalizeText(text);
  return includesAny(normalized, [
    "esli hotite",
    "podskazhite",
    "napishite",
    "mogu",
    "dalshe",
    "sleduyushchim soobshcheniem",
    "utochnite",
  ]);
}

export function runPostResponseQualityChecks(
  input: PostResponseQualityInput,
): PostResponseQualityResult {
  const issues: string[] = [];
  const reply = input.reply.trim();
  const normalized = normalizeText(reply);

  if (!reply) {
    issues.push("empty_reply");
  }

  if (input.structuredState.domain === "generators") {
    if (input.structuredState.nextBestAction === "ask_followup_questions") {
      if (looksLikeRecommendation(reply)) {
        issues.push("premature_recommendation");
      }

      if (!reply.includes("?") && !includesAny(normalized, ["utochn", "podskazh", "kakoe", "vse li"])) {
        issues.push("missing_followup_question");
      }
    }

    if (input.structuredState.nextBestAction === "recommend_options" && input.context.result.items.length === 0) {
      issues.push("recommendation_without_items");
    }

    if (
      input.context.criteria.voltageConfirmed !== true &&
      input.context.result.status === "recommend"
    ) {
      issues.push("generator_recommendation_without_voltage_confirmation");
    }

    if (
      input.context.criteria.applianceSummary.length > 0 &&
      input.context.criteria.simultaneousLoadConfirmed === null &&
      input.context.result.status === "recommend"
    ) {
      issues.push("generator_recommendation_without_simultaneous_load_confirmation");
    }

    // Не блокируем ответ из-за отсутствия подтверждения напряжения/нагрузки —
    // эти проверки информационные, но не должны заменять LLM-ответ на fallback
    const softIssues = new Set([
      "generator_recommendation_without_voltage_confirmation",
      "generator_recommendation_without_simultaneous_load_confirmation",
    ]);
    const hardIssues = issues.filter((i) => !softIssues.has(i));
    if (hardIssues.length === 0 && issues.length > 0) {
      return { accepted: true, reply, issues };
    }
  }

  if (
    input.structuredState.nextBestAction !== "fallback_response" &&
    input.structuredState.nextBestAction !== "move_to_deal_step" &&
    !hasNextStep(reply)
  ) {
    issues.push("missing_next_step");
  }

  if (input.context.topicScope === "offtopic" && !includesAny(normalized, ["bakaut", "tekhnik", "generator", "instrument"])) {
    issues.push("offtopic_not_redirected");
  }

  return issues.length > 0
    ? {
        accepted: false,
        reply: input.fallbackReply,
        issues,
      }
    : {
        accepted: true,
        reply,
        issues,
      };
}
