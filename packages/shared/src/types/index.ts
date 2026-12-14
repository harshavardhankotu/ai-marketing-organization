import { IndianLanguage } from '../constants/india.js';

export type AutonomyMode = 'SAFE' | 'ASSISTED' | 'AUTONOMOUS';
export type SectorRiskTier = 'LOW' | 'MEDIUM' | 'HIGH';

export type AgentCategory = 
  | 'RESEARCH_INTELLIGENCE'
  | 'CONTENT'
  | 'MARKETING_GROWTH'
  | 'ANALYTICS_LEARNING';

export type AgentStatus = 'IDLE' | 'BUSY' | 'PAUSED' | 'WAITING_APPROVAL' | 'ERROR' | 'THROTTLED';
export type TaskPriority = 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW' | 'BACKGROUND';
export type TaskStatus = 
  | 'PENDING'
  | 'QUEUED'
  | 'IN_PROGRESS'
  | 'WAITING_APPROVAL'
  | 'BLOCKED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type WorkflowStatus = 
  | 'PENDING'
  | 'RUNNING'
  | 'CHECKPOINTED'
  | 'WAITING_FOR_APPROVAL'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'EMERGENCY_STOPPED';

export type EvidenceCertainty = 'OBSERVED' | 'INFERRED' | 'HYPOTHESIZED' | 'PREDICTED' | 'CONFIRMED';

export type ExperimentStatus = 'DRAFT' | 'RUNNING' | 'EVALUATING' | 'CONCLUDED' | 'CANCELLED';
export type ExperimentOutcome = 'SCALE' | 'MODIFY' | 'STOP' | 'RERUN' | 'INCONCLUSIVE';

export type AttributionModelType = 'FIRST_TOUCH' | 'LAST_TOUCH' | 'LINEAR' | 'ASSISTED_CONVERSION';

export type MarketingChannel = 
  | 'WHATSAPP'
  | 'INSTAGRAM'
  | 'FACEBOOK'
  | 'GOOGLE_BUSINESS_PROFILE'
  | 'GOOGLE_SEARCH_ADS'
  | 'META_ADS'
  | 'YOUTUBE'
  | 'LINKEDIN'
  | 'EMAIL'
  | 'SMS';

export type AnalyticsEventType = 
  | 'impression'
  | 'view'
  | 'click'
  | 'engagement'
  | 'visit'
  | 'signup'
  | 'lead'
  | 'qualified_lead'
  | 'appointment'
  | 'purchase'
  | 'revenue'
  | 'retention'
  | 'unsubscribe'
  | 'campaign_interaction';

export interface Organization {
  id: string;
  name: string;
  slug: string;
  createdAt: string;
  updatedAt: string;
}

export interface User {
  id: string;
  organizationId: string;
  email: string;
  name: string;
  role: 'OWNER' | 'ADMIN' | 'MARKETER' | 'VIEWER';
  createdAt: string;
}

export interface OfferingItem {
  id?: string;
  title: string;
  description: string;
  priceMinor?: number; // Integer minor units (e.g. 4500000 paise or 5000 cents)
  priceINR?: number;   // Backward-compatible major units for INR
  price?: number;      // Major units in business currency
  currency?: string;
  billingModel?: 'ONE_TIME' | 'MONTHLY' | 'ANNUAL' | 'DEPOSIT' | 'USAGE' | 'CUSTOM';
  targetSegment?: string;
  deliverables?: string[];
  qualificationRules?: string[];
}

export interface BusinessProfile {
  id: string;
  organizationId: string;
  publicSlug?: string;
  name: string;
  verticalId: string;
  verticalName: string;
  riskTier: SectorRiskTier;
  country: string;
  currency: string;
  timezone: string;
  locale?: string;
  city: string;
  neighborhood: string;
  serviceArea?: string[];
  websiteUrl?: string;
  phone?: string;
  email?: string;
  primaryLanguage: string;
  secondaryLanguages: string[];
  brandVoice: string;
  valuePropositions: string[];
  offerings: OfferingItem[];
  constraints: {
    monthlyBudgetMinor?: number;
    monthlyBudgetINR?: number;
    maxDailySpendMinor?: number;
    maxDailySpendINR?: number;
    excludedTopics: string[];
    complianceMandates: string[];
    operatingHours?: Record<string, { open: string; close: string }>;
  };
  autonomyMode: AutonomyMode;
  killSwitchActive: boolean;
  killSwitchReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BusinessGoal {
  id: string;
  organizationId: string;
  businessId: string;
  title: string;
  targetMetric: string;
  targetValue: number;
  currentValue: number;
  metricUnit: string;
  timeframeDays: number;
  startDate: string;
  targetDate: string;
  budgetAllocatedINR: number;
  status: 'ACTIVE' | 'ACHIEVED' | 'AT_RISK' | 'PAUSED' | 'ABANDONED';
  kpis: {
    name: string;
    baseline: number;
    target: number;
    current: number;
    unit: string;
  }[];
  createdAt: string;
  updatedAt: string;
}

export interface AgentDescriptor {
  id: string;
  name: string;
  category: AgentCategory;
  role: string;
  systemInstruction: string;
  capabilities: string[];
  allowedTools: string[];
  inputSchema: Record<string, any>;
  outputSchema: Record<string, any>;
  confidenceThreshold: number;
  taskPermissions: string[];
  costBudget: number;
  executionLimits: {
    maxRetries: number;
    timeoutSeconds: number;
    maxTokens: number;
  };
  performanceMetrics: {
    completionRate: number;
    approvalRate: number;
    avgLatencyMs: number;
    totalExecutions: number;
    successfulExecutions: number;
    failedExecutions: number;
    costIncurredINR: number;
    statusText?: string;
  };
  memoryScope: 'BUSINESS' | 'MARKET' | 'CAMPAIGN' | 'AGENT' | 'SYSTEM';
  evaluationCriteria: string[];
  failurePolicy: 'RETRY' | 'ESCALATE_TO_SUPERVISOR' | 'FALLBACK_TO_HEURISTIC' | 'ABORT';
  retryPolicy: {
    maxAttempts: number;
    backoffBaseMs: number;
  };
  status: AgentStatus;
  version: string;
}

export interface StrategyRecord {
  id: string;
  organizationId: string;
  businessId: string;
  goalId: string;
  version: number;
  title: string;
  rationale: string;
  positioning: string;
  targetAudienceSegments: {
    segmentName: string;
    demographics: string;
    painPoints: string[];
    motivations: string[];
    localContext: string;
  }[];
  channelStrategy: {
    channel: MarketingChannel;
    budgetAllocationPercentage: number;
    projectedLeadSharePercentage: number;
    rationale: string;
    languages: IndianLanguage[];
  }[];
  contentThemes: string[];
  expectedLeads: number;
  expectedCostPerQualifiedLeadINR: number;
  status: 'ACTIVE' | 'SUPERSEDED' | 'ARCHIVED';
  createdAt: string;
  updatedAt: string;
}

export interface CampaignRecord {
  id: string;
  organizationId: string;
  businessId: string;
  strategyId: string;
  goalId: string;
  title: string;
  objective: string;
  channels: MarketingChannel[];
  targetAudience: string;
  geography: {
    city: string;
    neighborhoods: string[];
  };
  budgetINR: number;
  spentINR: number;
  status: 'DRAFT' | 'REVIEW' | 'SCHEDULED' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
  startDate: string;
  endDate: string;
  primaryKPI: string;
  targetQualifiedLeads: number;
  achievedQualifiedLeads: number;
  conversionThreshold: number;
  experimentPlanId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ContentAssetRecord {
  id: string;
  organizationId: string;
  campaignId: string;
  agentId: string;
  title: string;
  channel: MarketingChannel;
  contentType: 'POST' | 'STORY' | 'REEL_SCRIPT' | 'WHATSAPP_MESSAGE' | 'AD_COPY' | 'EMAIL' | 'LANDING_PAGE';
  language: IndianLanguage;
  content: string;
  mediaPrompt?: string;
  callToAction: string;
  targetFunnelStage: 'AWARENESS' | 'CONSIDERATION' | 'CONVERSION' | 'RETENTION';
  version: number;
  status: 'DRAFT' | 'QA_PENDING' | 'WAITING_APPROVAL' | 'APPROVED' | 'SCHEDULED' | 'PUBLISHED' | 'REJECTED';
  brandVoiceScore: number;
  factualConfidence: number;
  complianceFlags: string[];
  performance: {
    impressions: number;
    clicks: number;
    leads: number;
    qualifiedLeads: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface ResearchFindingRecord {
  id: string;
  organizationId: string;
  businessId: string;
  agentId: string;
  topic: string;
  market: string;
  finding: string;
  extractedEvidence: string;
  source: string;
  sourceUrl?: string;
  certainty: EvidenceCertainty;
  confidenceScore: number;
  relevanceScore: number;
  tags: string[];
  createdAt: string;
}

export interface DecisionRecord {
  id: string;
  organizationId: string;
  businessId: string;
  strategyId?: string;
  campaignId?: string;
  agentId: string;
  decision: string;
  reason: string;
  evidence: string;
  source: string;
  confidence: number;
  alternativesConsidered: string[];
  expectedOutcome: string;
  actualOutcome?: string;
  outcomeEvaluation?: 'EXCEEDED' | 'MET' | 'BELOW' | 'FAILED' | 'PENDING';
  impactDeltaPercent?: number;
  createdAt: string;
  evaluatedAt?: string;
}

export interface ExperimentRecord {
  id: string;
  organizationId: string;
  businessId: string;
  campaignId?: string;
  title: string;
  hypothesis: string;
  baseline: string;
  treatment: string;
  successMetric: string;
  minimumEvidenceRequirement: number;
  expectedEffect: string;
  startDate: string;
  endDate?: string;
  status: ExperimentStatus;
  outcome?: ExperimentOutcome;
  confidenceScore: number;
  decisionSummary?: string;
  metrics: {
    baselineSamples: number;
    baselineConversions: number;
    treatmentSamples: number;
    treatmentConversions: number;
    pVal: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface LearningRecord {
  id: string;
  organizationId: string;
  businessId: string;
  sourceExperimentId?: string;
  observation: string;
  hypothesis: string;
  experimentResult: string;
  learning: string;
  policyUpdate: string;
  confidence: number;
  appliedToStrategyVersion?: number;
  createdAt: string;
}

export interface HumanApprovalRequest {
  id: string;
  organizationId: string;
  businessId: string;
  requesterAgentId: string;
  title: string;
  description: string;
  entityType: 'CAMPAIGN' | 'CONTENT_ASSET' | 'BUDGET_INCREASE' | 'STRATEGY_UPDATE' | 'HIGH_RISK_PUBLISH';
  entityId: string;
  riskScore: number; // 0 - 100
  riskFactors: string[];
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CHANGES_REQUESTED';
  feedbackNotes?: string;
  reviewedByUserId?: string;
  createdAt: string;
  resolvedAt?: string;
}

export type ProviderLifecycleState =
  | 'CONFIGURED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'BLOCKED'
  | 'DISABLED'
  | 'NO_RECENT_EXECUTION';

export interface QuotaStatus {
  freeTierActive: boolean;
  geminiRequestsToday: number;
  geminiMaxDailyRequests: number;
  geminiTokensToday: number;
  geminiMaxDailyTokens: number;
  activeConcurrentCalls: number;
  maxConcurrentCalls: number;
  circuitBreakerTripped: boolean;
  geminiHealthState?: string;
  geminiAuthError?: boolean;
  geminiHealthReason?: string | null;
  statusLabel?: string;
  storageEngine?: 'LOCAL_SQLITE' | 'CLOUDFLARE_D1';
  runtimeEnvironment?: string;
  queueDepth: number;
  quotaWarning: boolean;
  throttledMode: boolean;
  authError?: boolean;
  authErrorState?: 'OK' | 'AUTH_ERROR';
  authErrorCode?: 'INVALID_KEY' | null;
  authErrorMessage?: string | null;
  healthStatus?: 'HEALTHY' | 'TRIPPED' | 'AUTH_ERROR';
}

export type DataClassification = 'REAL' | 'TEST' | 'SIMULATED' | 'MANUAL_VERIFIED';

export type CustomerJourneyStage = 
  | 'VISITOR' 
  | 'SESSION' 
  | 'LEAD' 
  | 'QUALIFIED_LEAD' 
  | 'OPPORTUNITY' 
  | 'CUSTOMER' 
  | 'CHURNED';

export type PaymentMethod = 
  | 'UPI' 
  | 'NETBANKING' 
  | 'CREDIT_CARD' 
  | 'DEBIT_CARD' 
  | 'NO_COST_EMI' 
  | 'CASH' 
  | 'OTHER';

export type PaymentGateway = 
  | 'RAZORPAY' 
  | 'CASHFREE' 
  | 'STRIPE' 
  | 'PHONEPE_PG' 
  | 'MANUAL' 
  | 'SIMULATED';

export interface CustomerTouchpoint {
  channel: MarketingChannel;
  campaignId?: string;
  timestamp: string;
  event: string;
  metadata?: Record<string, unknown>;
}

export type AttributionStatus = 'VERIFIED' | 'UNVERIFIED' | 'NOT_ATTRIBUTED';

export type GoogleAdsAccessLevel = 'STANDARD' | 'TEST_ACCOUNT' | 'NOT_CONFIGURED';
export type GoogleAdsAuthStatus = 'AUTHENTICATED' | 'REFRESH_TOKEN_EXPIRED' | 'UNAUTHENTICATED';
export type GoogleAdsAccountStatus = 'ACTIVE' | 'SUSPENDED' | 'UNCONFIGURED';

export interface GoogleClickRecord {
  gclid: string;
  customerId: string;
  campaignId: string;
  campaignName: string;
  adGroupId?: string;
  keyword?: string;
  device?: 'MOBILE' | 'DESKTOP' | 'TABLET' | string;
  clickType?: string;
  clickTimestamp: string;
  verificationSource: string;
  createdAt: string;
}

export interface AppointmentRecord {
  id: string;
  journeyId: string;
  businessId: string;
  patientName: string;
  appointmentDate: string;
  service: string;
  clinicLocation: string;
  clinicConfirmation: 'CONFIRMED' | 'PENDING' | 'CANCELLED';
  confirmationTimestamp: string;
  createdAt: string;
  updatedAt: string;
}

export interface CustomerJourneyRecord {
  id: string;
  organizationId: string;
  businessId: string;
  visitorId: string;
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  stage: CustomerJourneyStage;
  firstTouchChannel?: MarketingChannel;
  lastTouchChannel?: MarketingChannel;
  touchpoints: CustomerTouchpoint[];
  totalLifetimeValueINR: number;
  classification: DataClassification;
  gclid?: string;
  attributionStatus?: AttributionStatus;
  createdAt: string;
  updatedAt: string;
}

export interface TransactionRecord {
  id: string;
  organizationId: string;
  businessId: string;
  journeyId?: string;
  campaignId?: string;
  invoiceNumber: string;
  amountINR: number;
  paymentMethod: PaymentMethod;
  paymentGateway: PaymentGateway;
  transactionRef?: string;
  status: 'SUCCESS' | 'PENDING' | 'REFUNDED' | 'FAILED';
  classification: DataClassification;
  serviceRendered?: string;
  createdAt: string;
}

export interface AICostRecord {
  id: string;
  organizationId: string;
  businessId: string;
  agentId: string;
  division: AgentCategory;
  model: string;
  thinkingLevel: 'none' | 'low' | 'medium' | 'high';
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  estimatedCostINR: number;
  purpose: string;
  createdAt: string;
}

export type ExecutionType = 'LLM' | 'DETERMINISTIC' | 'HUMAN' | 'EXTERNAL';

export type LearningClassification = 'REAL_WORLD_LEARNING' | 'TEST_LEARNING' | 'SIMULATION_INSIGHT';

export type AICostStatus = 'VERIFIED' | 'MEASURED' | 'ESTIMATED' | 'UNKNOWN';

export type EvidenceSourceType = 'REAL_EXTERNAL_EVIDENCE' | 'REAL_INTERNAL_DATA' | 'TEST_DATA' | 'SIMULATED_DATA';

export interface ResearchFindingRecord {
  id: string;
  organizationId: string;
  businessId: string;
  agentId: string;
  topic: string;
  market: string;
  finding: string;
  extractedEvidence: string;
  source: string;
  certainty: EvidenceCertainty;
  confidenceScore: number;
  relevanceScore: number;
  sourceType: EvidenceSourceType;
  sourceReference: string;
  retrievedAt: string;
  evidenceStatus: string;
  dataClassification: DataClassification;
  createdAt: string;
}

export interface RevenueTruthSummary {
  realRevenueRecordedINR: number;
  realRevenueIndependentlyVerifiedINR: number;
  realMarketingAttributedRevenueINR: number;
  unattributedRealRevenueINR: number;
  testRevenueINR: number;
  simulatedRevenueINR: number;
  manualVerifiedRevenueINR?: number;
  // Aliases for clear reporting
  simulatedValueINR: number;
  aiCost: number;
  aiCostStatusReason?: string;
  totalTransactions: number;
  attributedTransactions: number;
  unattributedTransactions: number;
  marketingSpendINR: number;
  totalAICostINR: number;
  aiCostStatus: AICostStatus;
  aiCostPerQualifiedLeadINR: number;
  aiCostPerCustomerINR: number;
  roas: number;
  realRoas: number;
  testRoas: number;
  verifiedRoas: number;
  verifiedRoi: number;
  // Backwards-compatibility alias for realRevenueRecordedINR
  realRevenueINR: number;
  // Google Ads Attribution & Live Experiment Economics
  googleClicksCount?: number;
  trackedSessionsCount?: number;
  attributedLeadsCount?: number;
  unverifiedLeadsCount?: number;
  verifiedActualGoogleAdsSpendINR?: number;
}

export type RevenueReconciliationSummary = RevenueTruthSummary;

// ==========================================
// ATTRIBUTION EVIDENCE & PROVENANCE HIERARCHY
// ==========================================
export type AttributionHierarchyLevel = 
  | 'LEVEL_1_VERIFIED_GCLID' 
  | 'LEVEL_2_CAMPAIGN_CORRELATION' 
  | 'LEVEL_3_UTM_ONLY' 
  | 'LEVEL_4_UNKNOWN';

export interface AttributionEvidenceRecord {
  source: string;
  campaign?: string;
  gclid?: string;
  clickEvidence?: GoogleClickRecord;
  session?: string;
  visitor: string;
  lead?: string;
  customer?: string;
  transaction?: string;
  verificationStatus: 'MATCHED' | 'UNVERIFIED' | 'NOT_ATTRIBUTED';
  hierarchyLevel: AttributionHierarchyLevel;
  verificationTimestamp?: string;
  rationale: string;
}

// ==========================================
// REAL ECONOMICS ENGINE
// ==========================================
export interface RealEconomicsSummary {
  actualAdSpendINR: number;
  verifiedRealRevenueINR: number;
  attributedRealRevenueINR: number;
  unattributedRealRevenueINR: number;
  cacINR: number | 'UNKNOWN';
  cplINR: number | 'UNKNOWN';
  costPerConsultationINR: number | 'UNKNOWN';
  costPerCustomerINR: number | 'UNKNOWN';
  arpcINR: number | 'UNKNOWN';
  averageOrderValueINR?: number | null;
  grossMarginPercent: number;
  netContributionINR: number;
  verifiedRoas: number | 'N/A';
  verifiedRoi: number | 'N/A';
  // Organic Economics (Zero-Budget Mode)
  organicVisitors?: number;
  externalOrganicVisitors?: number;
  verifiedExternalVisitors?: number;
  organicLeads?: number;
  verifiedOrganicLeads?: number;
  organicQualifiedLeads?: number;
  organicConsultations?: number;
  organicCustomers?: number;
  organicVerifiedRevenueINR?: number;
  organicAttributedRevenueINR?: number;
  revenuePerOrganicLeadINR?: number | 'UNKNOWN';
  revenuePerOrganicCustomerINR?: number | 'UNKNOWN';
  organicConversionRatePercent?: number | 'UNKNOWN' | 'INSUFFICIENT_EVIDENCE';
  aiCostStatus?: AICostStatus;
  freeTierStatus?: 'FREE_TIER_VERIFIED' | 'ESTIMATED' | 'FREE_TIER_STATUS_UNKNOWN';
}

// ==========================================
// PREDICTION VS OUTCOME & AGENT SCORECARDS
// ==========================================
export type PredictionStatus = 'PREDICTION_PENDING' | 'RESOLVED' | 'INVALIDATED';
export type AgentSampleSizeTier = 'PILOT_SAMPLE' | 'EARLY_EVIDENCE' | 'ESTABLISHED';
export type AgentConfidenceLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export interface PredictionRecord {
  id: string;
  decisionId: string;
  agentId: string;
  businessId: string;
  status: PredictionStatus;
  expectedConversionRate?: number;
  expectedCplINR?: number;
  expectedCacINR?: number;
  expectedRevenueINR?: number;
  expectedRoas?: number;
  confidence: number;
  actualConversionRate?: number;
  actualCplINR?: number;
  actualCacINR?: number;
  actualRevenueINR?: number;
  actualRoas?: number;
  predictionError?: number;
  evaluatedAt?: string;
  createdAt: string;
}

export interface AgentScorecardRecord {
  agentId: string;
  agentName: string;
  division: AgentCategory;
  testDecisionsCount: number;
  realDecisionsCount: number;
  pendingPredictionsCount: number;
  resolvedPredictionsCount: number;
  sampleSizeTier: AgentSampleSizeTier;
  confidenceLevel: AgentConfidenceLevel;
  isTopPerformer: boolean;
  acceptedRecommendations: number;
  rejectedRecommendations: number;
  successfulActions: number;
  failedActions: number;
  averagePredictionAccuracyPercent: number;
  realRevenueInfluencedINR: number;
  realCostInfluencedINR: number;
  outcomeQualityScore: number;
}

// ==========================================
// MARKETING MEMORY & CAMPAIGN KNOWLEDGE GRAPH
// ==========================================
export type MarketingMemoryDimension =
  | 'WINNING_AUDIENCE'
  | 'WINNING_KEYWORD'
  | 'WINNING_CREATIVE'
  | 'WINNING_OFFER'
  | 'WINNING_LANDING_PAGE'
  | 'WINNING_CTA'
  | 'FAILED_EXPERIMENT'
  | 'COST_THRESHOLD'
  | 'CONVERSION_THRESHOLD'
  | 'COMPLIANCE_CONSTRAINT'
  | 'SEASONALITY'
  | 'GEOGRAPHY';

export type MarketingMemoryMaturity = 
  | 'HYPOTHESIS' 
  | 'PROMISING' 
  | 'SUPPORTED' 
  | 'PROVEN' 
  | 'INVALIDATED';

export interface EvidenceThresholdConfig {
  promisingMinObservations: number;    // default 1
  supportedMinObservations: number;    // default 5
  provenMinObservations: number;       // default 10
  provenMinCustomers: number;          // default 3
  provenPositiveNetContribution: boolean; // default true
}

export interface MarketingMemoryRecord {
  id: string;
  businessId: string;
  dimension: MarketingMemoryDimension;
  key: string;
  insight: string;
  evidenceReference: string;
  sourceType: EvidenceSourceType;
  confidence: number;
  maturity: MarketingMemoryMaturity;
  evidenceCount: number;
  verifiedRevenueINR: number;
  sampleThresholdMet?: boolean;
  verifiedAt: string;
  createdAt: string;
}

export interface TreatmentPlanRecord {
  id: string;
  businessId: string;
  journeyId: string;
  service: string;
  quotedAmountINR: number;
  acceptedTreatmentAmountINR: number;
  depositAmountINR: number;
  paidAmountINR: number;
  outstandingAmountINR: number;
  doctorNotes: string;
  clinicConfirmation: 'CONFIRMED' | 'PENDING' | 'REJECTED';
  confirmationSource: string;
  confirmationTimestamp: string;
  status: 'PROPOSED' | 'ACCEPTED' | 'REJECTED' | 'IN_PROGRESS' | 'COMPLETED';
  treatmentPlanReference?: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeGraphNode {
  id: string;
  type: 
    | 'CAMPAIGN' 
    | 'AD' 
    | 'KEYWORD' 
    | 'GOOGLE_CLICK' 
    | 'SESSION' 
    | 'VISITOR' 
    | 'LEAD' 
    | 'CONSULTATION' 
    | 'TREATMENT_PLAN' 
    | 'CUSTOMER' 
    | 'PAYMENT' 
    | 'TRANSACTION' 
    | 'REVENUE' 
    | 'SPEND';
  label: string;
  metadata: Record<string, unknown>;
}

export type KnowledgeGraphEdgeRelation =
  | 'POSSIBLY_ATTRIBUTED_TO'
  | 'VERIFIED_ATTRIBUTED_TO'
  | 'SCHEDULED'
  | 'ATTENDED'
  | 'ACCEPTED_TREATMENT'
  | 'PAID_DEPOSIT'
  | 'PAID_FULL'
  | 'GENERATED'
  | 'TARGETS'
  | 'TRIGGERED';

export interface KnowledgeGraphEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  relation: KnowledgeGraphEdgeRelation | string;
  verificationStatus: 'VERIFIED' | 'UNVERIFIED' | 'NOT_ATTRIBUTED';
  evidenceId?: string;
  weight?: number;
  timestamp?: string;
  metadata?: Record<string, unknown>;
}

// ==========================================
// IMMUTABLE TRUTH EVENTS (EVENT SOURCING)
// ==========================================
export type ImmutableTruthEventType =
  | 'LEAD_CREATED'
  | 'CONSULTATION_CONFIRMED'
  | 'CONSULTATION_COMPLETED'
  | 'TREATMENT_QUOTED'
  | 'TREATMENT_ACCEPTED'
  | 'PAYMENT_RECEIVED'
  | 'PAYMENT_VERIFIED'
  | 'ATTRIBUTION_VERIFIED'
  | 'ATTRIBUTION_REJECTED'
  | 'REFUND_VERIFIED'
  | 'MEMORY_MATURITY_CHANGED'
  | 'BUDGET_POLICY_TRIGGERED'
  | 'EXPERIMENT_LAUNCHED';

export interface ImmutableTruthEvent {
  id: string;
  businessId: string;
  eventType: ImmutableTruthEventType;
  journeyId?: string;
  entityId: string;
  entityType: string;
  actorId: string;
  actorType: 'AGENT' | 'CLINIC' | 'PATIENT' | 'SYSTEM' | 'EXTERNAL_GATEWAY';
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface ExperimentReasoningRetrospective {
  whatWasRight: string;
  whatWasWrong: string;
  whatRemainsUncertain: string;
  whatShouldChange: string;
  evidenceReferences: string[];
}

// ==========================================
// AUTONOMY CONTROLLER & GOVERNANCE
// ==========================================
export type AutonomyOperatingMode =
  | 'OBSERVE'
  | 'CONTROLLED_AUTONOMY'
  | 'ZERO_BUDGET_GROWTH'
  | 'AUTONOMOUS_OPTIMIZATION'
  | 'AUTONOMOUS_SCALING';

export interface BudgetPolicyRecord {
  maxAutonomousSpendINR: number;
  currentAutonomousSpendINR: number;
  remainingAutonomousBudgetINR: number;
  requiresOwnerApprovalAboveINR: number;
  stopConditionsTriggered: boolean;
  activeMode: AutonomyOperatingMode;
}

export interface StopConditionEvent {
  id: string;
  condition:
    | 'BUDGET_THRESHOLD_EXCEEDED'
    | 'CAC_EXCEEDS_MAX'
    | 'ROAS_FALLS_BELOW_MIN'
    | 'PAYMENT_VERIFICATION_FAILED'
    | 'ATTRIBUTION_CORRUPTION_DETECTED'
    | 'AUTHENTICATION_ERROR'
    | 'TENANT_MISMATCH'
    | 'COMPLIANCE_VIOLATION'
    | 'KILL_SWITCH_ACTIVATED';
  details: string;
  timestamp: string;
  campaignHalted: boolean;
}

export interface CampaignOptimizationProposal {
  id: string;
  businessId: string;
  agentId: string;
  actionType:
    | 'PAUSE_KEYWORD'
    | 'INCREASE_KEYWORD'
    | 'CHANGE_CREATIVE'
    | 'CHANGE_LANDING_PAGE'
    | 'CHANGE_AUDIENCE'
    | 'CHANGE_CTA'
    | 'SHIFT_BUDGET'
    | 'CREATE_VARIATION';
  targetEntityId: string;
  evidence: string;
  reason: string;
  confidence: number;
  expectedImpact: string;
  budgetImpactINR: number;
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  approvalStatus: 'PROPOSED' | 'APPROVED' | 'AUTO_EXECUTED' | 'REJECTED';
  createdAt: string;
}

export interface ExperimentCandidateProposal {
  id: string;
  businessId: string;
  agentId: string;
  hypothesis: string;
  control: string;
  treatment: string;
  primaryMetric: string;
  secondaryMetrics: string[];
  sampleSizeTarget: number;
  budgetINR: number;
  durationDays: number;
  successThreshold: string;
  stopCondition: string;
  risk: 'LOW' | 'MEDIUM' | 'HIGH';
  status: 'PROPOSED' | 'VALIDATED' | 'APPROVED' | 'RUNNING' | 'CONCLUDED';
  createdAt: string;
}

// ==========================================
// SYSTEM OPERATING STATE MACHINE
// ==========================================
export type SystemOperatingState =
  | 'NOT_READY'
  | 'DEGRADED_BUDGET_EXHAUSTED'
  | 'READY_FOR_REAL_EXPERIMENT'
  | 'LIVE_EXPERIMENT'
  | 'FIRST_REAL_LEAD'
  | 'FIRST_REAL_CONSULTATION'
  | 'FIRST_REAL_CUSTOMER'
  | 'FIRST_VERIFIED_REVENUE'
  | 'FIRST_MARKETING_ATTRIBUTED_REVENUE'
  | 'FIRST_REAL_WORLD_LEARNING'
  | 'EXPERIMENT_2_READY'
  | 'CONTROLLED_AUTONOMY'
  | 'PROFITABLE'
  | 'AUTONOMOUS_OPTIMIZATION'
  | 'AUTONOMOUS_SCALING';

export interface SystemReadinessCheck {
  id: string;
  name: string;
  passed: boolean;
  details: string;
  requiredForRealExperiment: boolean;
}

export interface SystemReadinessReport {
  status: SystemOperatingState;
  operatingState: SystemOperatingState;
  timestamp: string;
  passedChecks: number;
  totalChecks: number;
  checks: SystemReadinessCheck[];
  metrics?: {
    realLeadsCount: number;
    realConsultationsCount: number;
    realCustomersCount: number;
    realRevenueINR: number;
    realAttributedRevenueINR: number;
    realSpendINR: number;
    activeCampaignsCount: number;
    googleClicksCount?: number;
    googleClicksVerifiedCount?: number;
    trackedSessionsCount?: number;
    attributedLeadsCount?: number;
    unverifiedLeadsCount?: number;
    verifiedActualGoogleAdsSpendINR?: number;
  };
}

// ==========================================
// ZERO-BUDGET ORGANIC GROWTH PORTFOLIO
// ==========================================

export type OrganicMarketingChannel =
  | 'GOOGLE_BUSINESS_PROFILE'
  | 'ORGANIC_SEO'
  | 'INSTAGRAM_ORGANIC'
  | 'FACEBOOK_ORGANIC'
  | 'YOUTUBE_ORGANIC'
  | 'LINKEDIN_ORGANIC'
  | 'WHATSAPP_INBOUND'
  | 'REFERRALS'
  | 'LOCAL_PARTNERSHIPS'
  | 'DIRECT_OUTREACH';

export interface OrganicChannelRecord {
  id: string;
  businessId: string;
  channel: OrganicMarketingChannel;
  strategy: string;
  contentThemes: string[];
  callToAction: string;
  trackingTemplate: string;
  sourceEvidence: string;
  activeStatus: 'ACTIVE' | 'PLANNED' | 'PAUSED';
  metrics?: {
    impressions?: number | 'UNKNOWN';
    visits: number;
    leads: number;
    consultations: number;
    customers: number;
  };
}

export type OrganicContentType =
  | 'SHORT_VIDEO'
  | 'CAROUSEL'
  | 'IMAGE_POST'
  | 'FAQ'
  | 'PATIENT_EDUCATION'
  | 'DOCTOR_EXPLANATION'
  | 'BEFORE_AFTER'
  | 'MYTH_VS_FACT'
  | 'TREATMENT_PROCESS'
  | 'PRICING_EMI';

export type ContentApprovalStatus =
  | 'AI_DRAFT'
  | 'COMPLIANCE_CHECK'
  | 'PENDING_CLINIC_APPROVAL'
  | 'APPROVED'
  | 'REJECTED';

export type ContentPublicationStatus =
  | 'DRAFT'
  | 'SCHEDULED'
  | 'PUBLISHED'
  | 'ARCHIVED';

export interface OrganicContentAsset {
  id: string;
  businessId: string;
  channel: OrganicMarketingChannel;
  campaignId: string;
  contentType: OrganicContentType;
  title: string;
  body: string;
  callToAction: string;
  targetKeyword?: string;
  trackingParams: {
    utmSource: string;
    utmMedium: string;
    utmCampaign: string;
    utmContent: string;
  };
  createdByAgent: string;
  hasMedicalClaim: boolean;
  medicalClaimSource?: string;
  approvalStatus: ContentApprovalStatus;
  publicationStatus: ContentPublicationStatus;
  sourceEvidence?: string;
  clinicApprovedBy?: string;
  approvedAt?: string;
  publishedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LocalLandingPageRecord {
  slug: string;
  title: string;
  clinicName: string;
  location: string;
  service: string;
  contactPhone: string;
  whatsappNumber: string;
  ctaText: string;
  canonicalUrl: string;
  metaDescription: string;
  appointmentPath: string;
  verifiedDoctor: string;
  address: string;
}

export interface ReviewRequestRecord {
  id: string;
  businessId: string;
  customerId: string;
  journeyId: string;
  appointmentId: string;
  clinicConfirmation: 'CONFIRMED';
  channel: 'WHATSAPP' | 'SMS' | 'EMAIL';
  status: 'QUEUED' | 'SENT' | 'COMPLETED' | 'CANCELLED';
  requestTimestamp: string;
  feedbackScore?: number;
  externalReviewPlatform?: 'GOOGLE_BUSINESS_PROFILE' | 'PRACTO';
}

export interface ReferralPartnershipRecord {
  id: string;
  businessId: string;
  category:
    | 'EXISTING_PATIENT'
    | 'LOCAL_COMMUNITY'
    | 'HOUSING_SOCIETY'
    | 'CORPORATE_COMMUNITY'
    | 'PARTNER_CLINIC'
    | 'PROFESSIONAL';
  partnerName: string;
  contactPerson?: string;
  proposalDraft: string;
  offerTerms: string;
  approvalStatus: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'ACTIVE' | 'DECLINED';
  createdAt: string;
}

export interface DirectOutreachRecord {
  id: string;
  businessId: string;
  segment: string;
  prospectName: string;
  channel: 'LINKEDIN' | 'EMAIL' | 'WHATSAPP';
  messageDraft: string;
  complianceChecked: boolean;
  humanApproved: boolean;
  dispatched: boolean;
  dispatchTimestamp?: string;
  responseStatus: 'PENDING' | 'INTERESTED' | 'NOT_INTERESTED' | 'NO_RESPONSE';
  createdAt: string;
}

export interface GBPLocationInsights {
  businessId: string;
  searchImpressions: number | 'UNKNOWN';
  mapImpressions: number | 'UNKNOWN';
  callClicks: number;
  websiteClicks: number;
  directionRequests: number;
  reviewsCount: number;
  averageRating: number;
  lastSyncTimestamp: string;
}

export interface GBPPostRecord {
  id: string;
  businessId: string;
  summary: string;
  callToAction: 'BOOK' | 'CALL' | 'LEARN_MORE';
  url: string;
  postType: 'UPDATE' | 'EVENT' | 'OFFER';
  status: 'DRAFT' | 'PUBLISHED';
  publishedAt?: string;
}

export interface ZeroBudgetExperimentProposal {
  id: string;
  businessId: string;
  title: string;
  hypothesis: string;
  control: string;
  treatment: string;
  primaryMetric: string;
  secondaryMetrics: string[];
  successThreshold: string;
  stopCondition: string;
  budgetINR: 0;
  channel: OrganicMarketingChannel;
  status: 'PROPOSED' | 'APPROVED' | 'RUNNING' | 'CONCLUDED';
  createdAt: string;
}

// ==========================================
// REAL ORGANIC DISTRIBUTION & TRAFFIC PROVENANCE
// ==========================================

export type TrafficSource =
  | 'GOOGLE_ORGANIC'
  | 'GOOGLE_BUSINESS_PROFILE'
  | 'INSTAGRAM_ORGANIC'
  | 'FACEBOOK_ORGANIC'
  | 'YOUTUBE_ORGANIC'
  | 'WHATSAPP_INBOUND'
  | 'REFERRAL'
  | 'LOCAL_PARTNERSHIP'
  | 'DIRECT'
  | 'UNKNOWN'
  | 'TEST';

export type TrafficEvidenceStatus =
  | 'VERIFIED_EXTERNAL'
  | 'INTERNAL'
  | 'TEST'
  | 'UNKNOWN';

export interface VisitorSessionRecord {
  id: string;
  businessId: string;
  visitorId: string;
  sessionId: string;
  source: TrafficSource;
  referrer: string;
  landingPage: string;
  timestamp: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  trafficEvidenceStatus: TrafficEvidenceStatus;
  ipAddress?: string;
  userAgent?: string;
  isExternal: boolean;
  verificationReason: string;
  createdAt: string;
}

export type GBPOAuthStatus =
  | 'NOT_CONNECTED'
  | 'PENDING_AUTHORIZATION'
  | 'AUTHORIZED'
  | 'EXPIRED'
  | 'REVOKED';

export interface GBPOAuthRecord {
  businessId: string;
  googleAccountId: string;
  locationId: string;
  oauthStatus: GBPOAuthStatus;
  authorizationTimestamp?: string;
  tokenExpiry?: string;
  hasEncryptedRefreshToken: boolean;
  scopes: string[];
}

export type ChannelPublishingMode =
  | 'CAN_PUBLISH_AUTOMATICALLY'
  | 'REQUIRES_OWNER_AUTH'
  | 'REQUIRES_CLINIC_APPROVAL'
  | 'MANUAL_ONLY';

export type MedicalClaimSource =
  | 'CLINIC_PROVIDED'
  | 'VERIFIED_EXTERNAL'
  | 'PENDING_CLINIC_APPROVAL';

export interface PublicationEvidence {
  externalPostId: string;
  externalUrl: string;
  platform: string;
  verificationTimestamp: string;
  verifiedByUserId?: string;
  rawResponseSnippet?: string;
}

export interface AcquisitionEvidenceRecord {
  id: string;
  leadId: string;
  journeyId: string;
  customerName: string;
  leadStatus: 'REAL_LEAD' | 'TEST_LEAD';
  sourceProvenance: TrafficSource;
  trafficEvidenceStatus: TrafficEvidenceStatus;
  verifiedOrganic: boolean;
  evidenceDetails: string;
  timestamp: string;
}

// ==========================================
// UNIVERSAL COMMERCIAL OPERATING SYSTEM (UCOS)
// ==========================================

export * from './currency.js';

// 1. Universal Funnel Domain
export type FunnelType = 
  | 'CONSULTATION'
  | 'BOOKING'
  | 'QUOTE_REQUEST'
  | 'HIGH_TICKET'
  | 'DIRECT_PURCHASE'
  | 'LEAD_MAGNET'
  | 'DEMO'
  | 'CONTACT'
  | 'EVENT_REGISTRATION'
  | 'EMERGENCY'
  | 'UNIVERSAL';

export interface Funnel {
  id: string;
  businessId: string;
  organizationId: string;
  publicSlug: string;
  status: 'ACTIVE' | 'DRAFT' | 'ARCHIVED';
  funnelType: FunnelType;
  objective: string;
  targetIntent?: string;
  audience?: string;
  headline?: string;
  subheadline?: string;
  proofPoints: string[];
  offerIds: string[];
  ctaStrategy: string;
  qualificationStrategy?: string;
  schedulingStrategy?: string;
  paymentStrategy?: 'REQUIRED' | 'DEPOSIT' | 'OPTIONAL' | 'NONE';
  language: string;
  currency: string;
  designConfig: Record<string, any>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface FunnelPublicProfile {
  business: {
    id: string;
    publicSlug: string;
    name: string;
    verticalId: string;
    verticalName: string;
    country: string;
    currency: string;
    timezone: string;
    city: string;
    neighborhood?: string;
    websiteUrl?: string;
    phone?: string;
    email?: string;
    valuePropositions: string[];
  };
  funnel: {
    id: string;
    publicSlug: string;
    funnelType: FunnelType;
    headline: string;
    subheadline?: string;
    proofPoints: string[];
    ctaStrategy: string;
    paymentStrategy: 'REQUIRED' | 'DEPOSIT' | 'OPTIONAL' | 'NONE';
    currency: string;
  };
  offers: OfferingItem[];
}

// 2. Universal Offer Domain
export type BillingModel = 'ONE_TIME' | 'MONTHLY' | 'ANNUAL' | 'DEPOSIT' | 'USAGE' | 'CUSTOM';

export interface CustomerOffer {
  id: string;
  businessId: string;
  organizationId: string;
  title: string;
  description: string;
  category: string;
  priceMinor: number;
  currency: string;
  billingModel: BillingModel;
  depositMinor?: number;
  targetSegment?: string;
  deliverables: string[];
  qualificationRules: string[];
  availabilityRules: Record<string, any>;
  fulfillmentType: 'APPOINTMENT' | 'SERVICE_DELIVERY' | 'DIGITAL' | 'SHIPMENT' | 'SUBSCRIPTION' | 'CONSULTATION';
  active: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

// 3. Structured Intent Model
export type IntentUrgency = 'IMMEDIATE' | 'HIGH' | 'MEDIUM' | 'LOW';
export type PurchaseStage = 'AWARENESS' | 'EVALUATING' | 'READY_TO_BUY';

export interface StructuredIntent {
  problem?: string;
  serviceOrProduct?: string;
  urgency?: IntentUrgency;
  location?: string;
  preferredDate?: string;
  preferredTime?: string;
  budgetRange?: { minMinor?: number; maxMinor?: number; currency?: string };
  customerType?: 'B2B' | 'B2C';
  purchaseStage?: PurchaseStage;
  quantity?: number;
  preferredChannel?: MarketingChannel;
  language?: string;
  confidence: number;
  rawText: string;
}

// 4. Universal Qualification Model
export type QualificationStatus = 
  | 'QUALIFIED'
  | 'PARTIALLY_QUALIFIED'
  | 'NEEDS_INFORMATION'
  | 'INELIGIBLE';

export interface QualificationResult {
  status: QualificationStatus;
  fitScore: number;
  reasons: string[];
  missingFields: string[];
  eligibleOfferIds: string[];
  suggestedAction: string;
}

// 5. Universal Availability & Scheduling Model
export interface AvailabilitySlot {
  slotId: string;
  businessId: string;
  resourceId?: string;
  resourceType: 'STAFF' | 'PRACTITIONER' | 'ROOM' | 'TABLE' | 'VEHICLE' | 'VIRTUAL';
  startTime: string; // ISO 8601
  endTime: string;   // ISO 8601
  isAvailable: boolean;
  capacity: number;
  reservedCount: number;
}

export interface BookingReservation {
  id: string;
  businessId: string;
  organizationId: string;
  slotId: string;
  customerName: string;
  customerContact: string;
  serviceTitle: string;
  status: 'PENDING_CONFIRMATION' | 'CONFIRMED' | 'CANCELLED' | 'COMPLETED' | 'NO_SHOW';
  startTime: string;
  endTime: string;
  metadata?: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

// 6. Universal Order & Checkout Model
export type OrderStatus = 
  | 'QUOTE'
  | 'CHECKOUT'
  | 'ORDER'
  | 'PAYMENT_PENDING'
  | 'PAID'
  | 'FULFILLMENT'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'REFUNDED';

export interface UniversalOrder {
  id: string;
  businessId: string;
  organizationId: string;
  offerId: string;
  customerName: string;
  customerEmail?: string;
  customerPhone: string;
  amountMinor: number;
  currency: string;
  status: OrderStatus;
  paymentProvider?: 'RAZORPAY' | 'STRIPE' | 'MANUAL';
  providerOrderId?: string;
  providerPaymentId?: string;
  fulfillmentStatus: 'PENDING' | 'SCHEDULED' | 'IN_PROGRESS' | 'DELIVERED' | 'ACKNOWLEDGED';
  metadata: Record<string, any>;
  createdAt: string;
  updatedAt: string;
}

// 7. Universal Fulfillment Model
export interface FulfillmentTask {
  id: string;
  orderId: string;
  businessId: string;
  organizationId: string;
  title: string;
  fulfillmentType: string;
  assignedOwner?: string;
  slaHours: number;
  state: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'BLOCKED';
  deliverables: string[];
  evidence: string[];
  completedAt?: string;
  createdAt: string;
  updatedAt: string;
}