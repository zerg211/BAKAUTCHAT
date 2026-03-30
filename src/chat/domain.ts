import type { ChatCategory, ChatIntent, TopicScope } from "./types.js";
import { includesAny, normalizeText } from "./text.js";

const BUSINESS_HINTS = [
  "generator",
  "elektrostanc",
  "vibroplit",
  "vibrotramb",
  "benzorez",
  "shvonarez",
  "rezchik",
  "almaz",
  "armatur",
  "zapchast",
  "artikul",
  "raskhodnik",
  "detal",
  "koles",
  "kryshk",
  "gofr",
  "dvigatel",
  "disk",
  "koronk",
  "dacha",
  "dom",
  "garazh",
  "stroyk",
  "rezerv",
  "oborudovan",
  "instrument",
  "benzin",
  "dizel",
  "maslo",
  "potrebl",
  "moshchn",
  "lampoch",
  "nasos",
  "holodilnik",
  "kotel",
  "chaynik",
  "rozetk",
  "usb",
  "napryazhen",
  "faz",
  "avr",
  "invertor",
  "inverter",
  "dostavk",
  "oplata",
  "nalich",
  "schet",
  "kupit",
  "zakaz",
];

const OFFTOPIC_HINTS = [
  "lazan",
  "recept",
  "kak prigotovit",
  "sup",
  "pizza",
  "film",
  "serial",
  "anekdot",
  "stih",
  "pogoda",
  "valyut",
  "kripto",
  "goryskop",
  "sonnik",
];

export function detectTopicScope(
  message: string,
  intent: ChatIntent,
  category: ChatCategory,
  stickyCategory: ChatCategory,
): TopicScope {
  const text = normalizeText(message);

  if (includesAny(text, OFFTOPIC_HINTS)) {
    return "offtopic";
  }

  if (category !== "general") {
    return "on_topic";
  }

  if (intent === "company_info" || intent === "pricing" || intent === "availability" || intent === "contact_request") {
    return "on_topic";
  }

  if (stickyCategory !== "general" && !includesAny(text, OFFTOPIC_HINTS)) {
    return "adjacent";
  }

  if (includesAny(text, BUSINESS_HINTS)) {
    return "adjacent";
  }

  return "offtopic";
}
