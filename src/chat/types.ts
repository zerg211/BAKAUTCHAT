export type Role = "user" | "assistant";

export type ChatMessage = {
  role: Role;
  content: string;
  createdAt: number;
};

export type ChatCategory =
  | "generator"
  | "plate"
  | "rammer"
  | "cutter"
  | "diamond"
  | "rebar"
  | "spare_parts"
  | "general";

export type ChatIntent =
  | "greeting"
  | "thanks"
  | "company_info"
  | "consultation"
  | "show_image"
  | "product_search"
  | "refine_search"
  | "pricing"
  | "availability"
  | "comparison"
  | "contact_request"
  | "unknown";

export type TopicScope = "on_topic" | "adjacent" | "offtopic";

export type AssistantDomain =
  | "generators"
  | "compaction_equipment"
  | "cutting_equipment"
  | "spare_parts"
  | "service_support"
  | "availability_price"
  | "general_fallback";

export type AssistantIntent =
  | "greeting"
  | "selection"
  | "comparison"
  | "technical_question"
  | "compatibility_check"
  | "availability_request"
  | "price_request"
  | "service_request"
  | "contact_request"
  | "clarification"
  | "fallback";

export type ConversationStage =
  | "greeting"
  | "discovery"
  | "qualification"
  | "recommendation"
  | "objection_handling"
  | "closing_next_step"
  | "fallback";

export type PromptName =
  | "base_assistant"
  | "router"
  | "generators"
  | "generators_discovery"
  | "generators_qualification"
  | "generators_recommendation"
  | "generators_objection"
  | "generators_closing"
  | "compaction"
  | "spare_parts"
  | "fallback";

export type VerifiedSource =
  | "catalog_verified"
  | "website_verified"
  | "vendor_verified"
  | "manual_verified";

export type CatalogIndexCategory =
  | "generators"
  | "compaction"
  | "cutting"
  | "diamond_tools"
  | "rebar_equipment"
  | "spare_parts"
  | "power_accessories"
  | "concrete_equipment"
  | "demolition"
  | "other";

export type RankingCriterion =
  | "default"
  | "price"
  | "quiet"
  | "reserve"
  | "reliability"
  | "more_options";

export type ShortlistStrategy =
  | "initial"
  | "explain_current_shortlist"
  | "rerank_candidate_pool"
  | "rebuild_shortlist_from_catalog";

export type PendingQuestionFact =
  | "application"
  | "generator_load"
  | "voltage"
  | "simultaneous_load"
  | "pump_details"
  | "autostart"
  | "priority"
  | "surface"
  | "material"
  | "diameter"
  | "equipment_model"
  | "part_identifier";

export type NextBestAction =
  | "ask_followup_questions"
  | "answer_with_context"
  | "recommend_options"
  | "clarify_uncertainty"
  | "fallback_response"
  | "move_to_deal_step";

export type StructuredConversationState = {
  domain: AssistantDomain;
  intent: AssistantIntent;
  stage: ConversationStage;
  extractedFacts: Record<string, unknown>;
  missingFacts: string[];
  conversationSummary: string;
  uncertaintyFlags: string[];
  nextBestAction: NextBestAction;
  selectedPrompt: PromptName;
  activePrompts: PromptName[];
};

export type RouterDecision = StructuredConversationState;

export type RawCatalogItem = {
  url: string;
  name: string;
  brand: string | null;
  categoryRaw: string | null;
  categoryNormalized: string | null;
  breadcrumbs: string[];
  shortDescription: string | null;
  sku: string | null;
  priceText: string | null;
  priceValue: number | null;
  availability: string | null;
  images: string[];
  sourceType: "jsonld" | "html";
  sourceUrl: string;
  sourceTimestamp: string;
  rawSpecs: ProductSpec[];
  rawSpecsBlock: string | null;
  structuredAttributes: StructuredCatalogAttributes;
  powerKw: number | null;
  weightKg: number | null;
  fuel: string | null;
  inverter: boolean;
  avr: boolean;
  portable: boolean;
  reversible: boolean;
  inContainer: boolean;
  inCanopy: boolean;
  phases: number | null;
  useHints: string[];
};

export type ProductSpec = {
  label: string;
  value: string;
};

export type StructuredCatalogAttributes = {
  generatorType: string | null;
  fuelType: string | null;
  ratedPower220Kw: number | null;
  ratedPower380Kw: number | null;
  maxPowerKw: number | null;
  phases: number | null;
  voltage: string | null;
  starterType: string | null;
  autostart: boolean | null;
  tankVolumeL: number | null;
  fuelConsumptionLph: number | null;
  avr: boolean | null;
  inverter: boolean | null;
  noiseLevelDb: number | null;
  weightKg: number | null;
  dimensionsMm: string | null;
  engineBrand: string | null;
  engineModel: string | null;
  operatingWeightKg: number | null;
  plateType: string | null;
  centrifugalForceKn: number | null;
  compactionDepthMm: number | null;
  plateWidthMm: number | null;
  travelSpeedMpm: number | null;
  waterTank: boolean | null;
  diameterMm: number | null;
  boreMm: number | null;
  material: string | null;
  cuttingType: string | null;
  wetOrDry: string | null;
  segmentType: string | null;
  application: string | null;
  article: string | null;
  compatibleModels: string[];
  partType: string | null;
  notes: string | null;
};

export type ApplianceLoadSource = "built_in" | "knowledge_store" | "live_web" | "llm";

export type ApplianceItem = {
  id: string;
  title: string;
  quantity: number;
  runningWatts: number;
  startupWatts: number;
  assumed: boolean;
  note?: string;
  deviceType?: string | null;
  brand?: string | null;
  model?: string | null;
  source?: ApplianceLoadSource;
  originalLabel?: string | null;
};

export type NormalizedCatalogAttributes = {
  categoryRoot: string;
  categoryLabel: string;
  subcategorySlug: string;
  subcategoryLabel: string;
  productTypes: string[];
  keywords: string[];
  modelTokens: string[];
  useHints: string[];
  powerKw: number | null;
  weightKg: number | null;
  fuel: string | null;
  inverter: boolean;
  avr: boolean;
  portable: boolean;
  reversible: boolean;
  inContainer: boolean;
  inCanopy: boolean;
  phases: number | null;
  bladeSizeInch: number | null;
  bladeDiameterMm: number | null;
  rebarCapacityMm: number | null;
  color: string | null;
  sizeClass: "compact" | "mid" | "heavy" | null;
  priceBand: "budget" | "mid" | "premium" | "enterprise" | null;
};

export type CatalogItem = RawCatalogItem & {
  id: string;
  category: CatalogIndexCategory;
  subcategory: string;
  price: number | null;
  chatCategory: ChatCategory | null;
  searchableText: string;
  searchableTokens: string[];
  bladeSizeInch: number | null;
  rebarCapacityMm: number | null;
  isHandheldCutter: boolean;
  isFloorCutter: boolean;
  isStraightPlate: boolean;
  normalizedAttributes: NormalizedCatalogAttributes;
};

export type SearchCriteria = {
  brands: string[];
  fuels: string[];
  applications: string[];
  materials: string[];
  surfaces: string[];
  mentionedModels: string[];
  partNumbers: string[];
  equipmentModels: string[];
  partDescriptionHints: string[];
  applianceSummary: string[];
  applianceItems: ApplianceItem[];
  applianceKnowledgeNotes: string[];
  budgetMin: number | null;
  budgetMax: number | null;
  targetPowerKw: number | null;
  minPowerKw: number | null;
  maxPowerKw: number | null;
  estimatedRunningKw: number | null;
  estimatedPeakKw: number | null;
  recommendedPowerKw: number | null;
  targetWeightKg: number | null;
  minWeightKg: number | null;
  maxWeightKg: number | null;
  targetDepthMm: number | null;
  targetDiameterMm: number | null;
  phases: 1 | 3 | null;
  voltage: 220 | 380 | null;
  voltageConfirmed: boolean | null;
  pumpDetailsConfirmed: boolean | null;
  needsQuiet: boolean | null;
  needsPortable: boolean | null;
  needsReserve: boolean | null;
  simultaneousLoadConfirmed: boolean | null;
  needsAutostart: boolean | null;
  needsUsbOutput: boolean | null;
  needsInverter: boolean | null;
  needsAvr: boolean | null;
  wantsCanopy: boolean | null;
  wantsContainer: boolean | null;
  needsReversible: boolean | null;
  wantsStraightPlate: boolean | null;
  wantsHandheld: boolean | null;
  wantsFloorSaw: boolean | null;
  preferBudget: boolean | null;
  preferPremium: boolean | null;
  compatibilityRequested: boolean | null;
  productMode: "cut" | "bend" | null;
};

export type CategoryConversationState = {
  criteria: SearchCriteria;
  askedFieldKeys: string[];
  pendingQuestionKey: string | null;
  pendingQuestionText: string | null;
  pendingQuestionFacts: PendingQuestionFact[];
  lastRecommendedIds: string[];
  selectedItemId: string | null;
  leadName: string | null;
  leadPhone: string | null;
  candidatePool: SearchCandidate[];
  currentShortlist: SearchCandidate[];
  shortlistStrategy: ShortlistStrategy | null;
  lastRankingCriterion: RankingCriterion | null;
};

export type SessionData = {
  history: ChatMessage[];
  stickyCategory: ChatCategory;
  categories: Partial<Record<ChatCategory, CategoryConversationState>>;
  seenItemIds: string[];
  turn: number;
  lastIdleFollowUpTurn: number | null;
  lastUserActivityAt: number | null;
  structured: StructuredConversationState;
};

export type MessageAnalysis = {
  rawMessage: string;
  normalizedMessage: string;
  intent: ChatIntent;
  category: ChatCategory;
  topicScope: TopicScope;
  usesStickyCategory: boolean;
  criteriaPatch: Partial<SearchCriteria>;
};

export type SearchCandidate = {
  item: CatalogItem;
  score: number;
  reasons: string[];
};

export type SearchStatus = "recommend" | "clarify" | "no_match";

export type SearchResult = {
  category: ChatCategory;
  status: SearchStatus;
  items: SearchCandidate[];
  candidatePool?: SearchCandidate[];
  closestItems: SearchCandidate[];
  askedFieldKey: string | null;
  nextQuestion: string | null;
  criteriaSummary: string[];
  noMatchReason: string | null;
  shortlistStrategy?: ShortlistStrategy | null;
  rankingCriterion?: RankingCriterion | null;
  assumptionNotes?: string[];
};

export type ChatTurnResult = {
  reply: string;
  category: ChatCategory;
  intent: ChatIntent;
  images?: ChatImageAttachment[];
  products?: ChatProductCard[];
};

export type ChatImageAttachment = {
  url: string;
  alt: string;
  itemName: string;
  itemUrl: string;
};

export type ChatProductCard = {
  itemName: string;
  itemUrl: string;
  imageUrl: string | null;
  priceText: string | null;
  facts: string[];
  benefit: string;
};

export type ReplyContext = {
  category: ChatCategory;
  intent: ChatIntent;
  topicScope: TopicScope;
  query: string;
  criteria: SearchCriteria;
  result: SearchResult;
  session: SessionData;
  previousAsked: boolean;
};

export function createEmptyStructuredConversationState(): StructuredConversationState {
  return {
    domain: "general_fallback",
    intent: "fallback",
    stage: "fallback",
    extractedFacts: {},
    missingFacts: [],
    conversationSummary: "",
    uncertaintyFlags: [],
    nextBestAction: "fallback_response",
    selectedPrompt: "fallback",
    activePrompts: ["base_assistant", "router", "fallback"],
  };
}
