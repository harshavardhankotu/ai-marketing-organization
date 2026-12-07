import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { apiRouter } from '../../src/routes/api.js';
import { resetDbForTesting, closeDb, getDb } from '../../src/db/client.js';
import { D1RevenueRepository } from '../../src/db/d1-revenue-repository.js';
import {
  AdmissionsShadowEvaluator,
  AdmissionsShadowError,
  evaluateAdmissionsSnapshot
} from '../../src/revenue/admissions-shadow-evaluator.js';
import {
  createTrustedInternalBookingProvenance,
  deriveBookingProvenance
} from '../../src/revenue/availability-engine.js';
import { WhatsAppAdapter, EmailAdapter } from '../../src/integrations/adapter-base.js';
import { BrevoMcpClient } from '../../src/integrations/brevo-mcp-client.js';
import { RazorpayAdapter } from '../../src/integrations/razorpay.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { SearchDiscoveryProvider } from '../../src/research/search-discovery-provider.js';
import { OutboundEngine } from '../../src/revenue/outbound-engine.js';
import { OwnerAuthService } from '../../src/auth/owner-auth.js';

const NOW_ISO = '2026-12-07T10:00:00.000Z';

function seedTenant(
  db: ReturnType<typeof getDb>,
  opts: {
    orgId: string;
    orgSlug: string;
    bizId: string;
    bizName: string;
    publicSlug: string;
    verticalId: string;
    verticalName: string;
    publicLive?: number;
    killSwitchActive?: number;
    killSwitchReason?: string | null;
  }
) {
  db.prepare(`
    INSERT OR IGNORE INTO organizations (id, name, slug)
    VALUES (?, ?, ?)
  `).run(opts.orgId, `${opts.bizName} Org`, opts.orgSlug);

  db.prepare(`
    INSERT OR REPLACE INTO businesses (
      id, organization_id, name, public_slug, vertical_id, vertical_name,
      risk_tier, country, currency, timezone, city, neighborhood,
      primary_language, brand_voice, autonomy_mode, public_live,
      kill_switch_active, kill_switch_reason
    ) VALUES (?, ?, ?, ?, ?, ?, 'MEDIUM', 'IN', 'INR', 'Asia/Kolkata', 'Hyderabad', 'Madhapur', 'English', 'Clear academic guidance', 'ASSISTED', ?, ?, ?)
  `).run(
    opts.bizId,
    opts.orgId,
    opts.bizName,
    opts.publicSlug,
    opts.verticalId,
    opts.verticalName,
    opts.publicLive ?? 1,
    opts.killSwitchActive ?? 0,
    opts.killSwitchReason ?? null
  );
}

describe('Admissions Shadow Mode (Phases 1-3 + Snapshot Adapter)', () => {
  const originalEnv = { ...process.env };
  let app: Hono;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const orgId = 'org_inst_alpha';
  const bizId = 'biz_inst_alpha';
  const otherOrgId = 'org_inst_beta';
  const otherBizId = 'biz_inst_beta';

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv, NODE_ENV: 'test' };
    delete process.env.RENDER;
    resetDbForTesting();

    app = new Hono();
    app.route('/api/v1', apiRouter);

    // Fail immediately if ANY external provider or network fetch is invoked
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      throw new Error(`HERMETIC_VIOLATION: Unexpected external fetch called for ${String(input)}`);
    });
    vi.spyOn(WhatsAppAdapter.prototype, 'publish').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: WhatsAppAdapter.publish must never be called');
    });
    vi.spyOn(EmailAdapter.prototype, 'publish').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: EmailAdapter.publish must never be called');
    });
    vi.spyOn(BrevoMcpClient.prototype, 'sendTransactionalEmail').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: BrevoMcpClient.sendTransactionalEmail must never be called');
    });
    vi.spyOn(RazorpayAdapter.prototype, 'createPaymentOrder').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: RazorpayAdapter.createPaymentOrder must never be called');
    });
    vi.spyOn(RazorpayAdapter.prototype, 'createPaymentLink').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: RazorpayAdapter.createPaymentLink must never be called');
    });
    vi.spyOn(GeminiProvider.prototype, 'generateStructured').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: GeminiProvider.generateStructured must never be called');
    });
    vi.spyOn(GeminiProvider.prototype, 'generateGroundedContent').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: GeminiProvider.generateGroundedContent must never be called');
    });
    vi.spyOn(SearchDiscoveryProvider.prototype, 'search').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: SearchDiscoveryProvider.search (Google/Tavily) must never be called');
    });
    vi.spyOn(OutboundEngine.prototype, 'dispatch').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: OutboundEngine.dispatch must never be called');
    });
    vi.spyOn(OutboundEngine.prototype, 'sendWhatsAppMessage').mockImplementation(async () => {
      throw new Error('HERMETIC_VIOLATION: OutboundEngine.sendWhatsAppMessage must never be called');
    });

    const db = getDb();
    seedTenant(db, {
      orgId,
      orgSlug: 'inst-alpha',
      bizId,
      bizName: 'Pragati Tech Academy',
      publicSlug: 'pragati-tech-academy',
      verticalId: 'EDUCATION_COACHING',
      verticalName: 'Coaching & Training Institute'
    });
    seedTenant(db, {
      orgId: otherOrgId,
      orgSlug: 'inst-beta',
      bizId: otherBizId,
      bizName: 'Apex UPSC Academy',
      publicSlug: 'apex-upsc-academy',
      verticalId: 'EDUCATION_COACHING',
      verticalName: 'Coaching Centres & Test Prep'
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    closeDb();
  });

  it('1. detects an old REAL enquiry without an active pipeline row (and ignores <5m, non-REAL, or junk-only exclusion)', async () => {
    const db = getDb();

    // Unanswered REAL LEAD > 5m old (20m old) -> MUST detect
    db.prepare(`
      INSERT INTO customer_journeys (
        id, organization_id, business_id, visitor_id, stage, first_touch_channel,
        customer_name, customer_phone, customer_email, classification, created_at, updated_at
      ) VALUES (
        'jrn_old_unanswered', ?, ?, 'vis_1', 'LEAD', 'WHATSAPP',
        'Rohan SecretPII', '+919876543210', 'rohan.pii@example.com', 'REAL',
        '2026-12-07 09:40:00', '2026-12-07 09:40:00'
      )
    `).run(orgId, bizId);

    // REAL LEAD < 5m old (2m old) -> MUST NOT recommend yet
    db.prepare(`
      INSERT INTO customer_journeys (
        id, organization_id, business_id, visitor_id, stage, first_touch_channel, classification, created_at, updated_at
      ) VALUES (
        'jrn_too_fresh', ?, ?, 'vis_2', 'LEAD', 'WEBSITE', 'REAL',
        '2026-12-07 09:58:00', '2026-12-07 09:58:00'
      )
    `).run(orgId, bizId);

    // REAL QUALIFIED_LEAD > 5m old WITH active non-test non-junk pipeline -> MUST NOT flag unanswered
    db.prepare(`
      INSERT INTO customer_journeys (
        id, organization_id, business_id, visitor_id, stage, first_touch_channel, classification, created_at, updated_at
      ) VALUES (
        'jrn_has_pipeline', ?, ?, 'vis_3', 'QUALIFIED_LEAD', 'INSTAGRAM', 'REAL',
        '2026-12-07 08:00:00', '2026-12-07 08:00:00'
      )
    `).run(orgId, bizId);
    db.prepare(`
      INSERT INTO sales_pipeline (
        id, business_id, organization_id, journey_id, stage, owner_agent, is_test, is_junk
      ) VALUES ('sp_active_linked', ?, ?, 'jrn_has_pipeline', 'CONTACTED', 'counsellor_priya', 0, 0)
    `).run(bizId, orgId);

    // TEST journey -> MUST NOT detect
    db.prepare(`
      INSERT INTO customer_journeys (
        id, organization_id, business_id, visitor_id, stage, first_touch_channel, classification, created_at, updated_at
      ) VALUES (
        'jrn_test_only', ?, ?, 'vis_4', 'LEAD', 'WHATSAPP', 'TEST',
        '2026-12-07 08:00:00', '2026-12-07 08:00:00'
      )
    `).run(orgId, bizId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.counts.unansweredEnquiries).toBe(1);
    const rec = report.recommendations.find((r) => r.category === 'UNANSWERED_ENQUIRY');
    expect(rec).toBeDefined();
    expect(rec?.evidence.table).toBe('customer_journeys');
    expect(rec?.evidence.recordId).toBe('jrn_old_unanswered');
    expect(rec?.evidence.status).toBe('LEAD');

    // Ensure zero PII in report JSON
    const raw = JSON.stringify(report);
    expect(raw).not.toContain('Rohan SecretPII');
    expect(raw).not.toContain('9876543210');
    expect(raw).not.toContain('rohan.pii@example.com');
  });

  it('2. detects a REAL pipeline follow-up with explicit next_action_at in the past and skips missing dates & terminal stages', async () => {
    const db = getDb();

    // Overdue active REAL follow-up -> MUST detect
    db.prepare(`
      INSERT INTO sales_pipeline (
        id, business_id, organization_id, stage, owner_agent, next_action, next_action_at, is_test, is_junk
      ) VALUES (
        'sp_overdue_01', ?, ?, 'QUALIFIED', 'admissions_agent_a', 'Call back', '2026-12-07 08:30:00', 0, 0
      )
    `).run(bizId, orgId);

    // Missing next_action_at -> MUST NOT infer due date
    db.prepare(`
      INSERT INTO sales_pipeline (
        id, business_id, organization_id, stage, owner_agent, next_action_at, is_test, is_junk
      ) VALUES ('sp_no_due', ?, ?, 'CONTACTED', 'admissions_agent_a', NULL, 0, 0)
    `).run(bizId, orgId);

    // Terminal stage PAID with past next_action_at -> MUST exclude
    db.prepare(`
      INSERT INTO sales_pipeline (
        id, business_id, organization_id, stage, owner_agent, next_action_at, is_test, is_junk
      ) VALUES ('sp_paid_terminal', ?, ?, 'PAID', 'admissions_agent_a', '2026-12-07 07:00:00', 0, 0)
    `).run(bizId, orgId);

    // Test & junk rows with past next_action_at -> MUST exclude
    db.prepare(`
      INSERT INTO sales_pipeline (
        id, business_id, organization_id, stage, owner_agent, next_action_at, is_test, is_junk
      ) VALUES
      ('sp_test_overdue', ?, ?, 'QUALIFIED', 'bot_test', '2026-12-07 07:00:00', 1, 0),
      ('sp_junk_overdue', ?, ?, 'QUALIFIED', 'bot_junk', '2026-12-07 07:00:00', 0, 1)
    `).run(bizId, orgId, bizId, orgId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.counts.missedFollowUps).toBe(1);
    const rec = report.recommendations.find((r) => r.category === 'MISSED_FOLLOW_UP');
    expect(rec?.evidence.recordId).toBe('sp_overdue_01');
    expect(rec?.evidence.table).toBe('sales_pipeline');
  });

  it('3. detects provenance-tagged REAL NO_SHOW and due PENDING_CONFIRMATION bookings while excluding TEST/SIMULATED and legacy unclassified rows', async () => {
    const db = getDb();

    // REAL NO_SHOW -> MUST detect
    db.prepare(`
      INSERT INTO booking_reservations (
        id, business_id, organization_id, slot_id, customer_name, customer_contact,
        service_title, status, start_time, end_time, metadata_json
      ) VALUES (
        'res_real_noshow', ?, ?, 'slot_1', 'Hidden Student A', '+919000011111',
        'Full Stack Demo', 'NO_SHOW', '2026-12-07T08:00:00.000Z', '2026-12-07T08:30:00.000Z',
        ?
      )
    `).run(bizId, orgId, JSON.stringify({ classification: 'REAL', is_test: 0, intakeSource: 'PUBLIC_BOOKING' }));

    // REAL PENDING_CONFIRMATION within next 2 hours (10:45 vs NOW 10:00) -> MUST detect
    db.prepare(`
      INSERT INTO booking_reservations (
        id, business_id, organization_id, slot_id, customer_name, customer_contact,
        service_title, status, start_time, end_time, metadata_json
      ) VALUES (
        'res_real_pending_due', ?, ?, 'slot_2', 'Hidden Student B', '+919000022222',
        'Data Science Demo', 'PENDING_CONFIRMATION', '2026-12-07T10:45:00.000Z', '2026-12-07T11:15:00.000Z',
        ?
      )
    `).run(bizId, orgId, JSON.stringify({ classification: 'REAL', is_test: 0, intakeSource: 'PUBLIC_BOOKING' }));

    // REAL PENDING_CONFIRMATION far in future (16:00) -> NOT due yet
    db.prepare(`
      INSERT INTO booking_reservations (
        id, business_id, organization_id, slot_id, customer_name, customer_contact,
        service_title, status, start_time, end_time, metadata_json
      ) VALUES (
        'res_real_pending_later', ?, ?, 'slot_3', 'Hidden Student C', '+919000033333',
        'Data Science Demo', 'PENDING_CONFIRMATION', '2026-12-07T16:00:00.000Z', '2026-12-07T16:30:00.000Z',
        ?
      )
    `).run(bizId, orgId, JSON.stringify({ classification: 'REAL', is_test: 0, intakeSource: 'PUBLIC_BOOKING' }));

    // TEST & SIMULATED bookings -> MUST exclude and count in excludedTestBookingCount
    db.prepare(`
      INSERT INTO booking_reservations (
        id, business_id, organization_id, slot_id, customer_name, customer_contact,
        service_title, status, start_time, end_time, metadata_json
      ) VALUES
      ('res_test_noshow', ?, ?, 'slot_4', 'Test User', '+919000044444', 'Demo', 'NO_SHOW', '2026-12-07T08:00:00.000Z', '2026-12-07T08:30:00.000Z', ?),
      ('res_sim_pending', ?, ?, 'slot_5', 'Sim User', '+919000055555', 'Demo', 'PENDING_CONFIRMATION', '2026-12-07T10:15:00.000Z', '2026-12-07T10:45:00.000Z', ?)
    `).run(
      bizId, orgId, JSON.stringify({ classification: 'TEST', is_test: 1, intakeSource: 'PUBLIC_BOOKING' }),
      bizId, orgId, JSON.stringify({ classification: 'SIMULATED', is_test: 1, intakeSource: 'PUBLIC_BOOKING' })
    );

    // Legacy unclassified bookings (empty metadata_json / missing provenance) -> MUST exclude and count separately
    db.prepare(`
      INSERT INTO booking_reservations (
        id, business_id, organization_id, slot_id, customer_name, customer_contact,
        service_title, status, start_time, end_time, metadata_json
      ) VALUES
      ('res_legacy_unclassified_1', ?, ?, 'slot_6', 'Legacy User 1', '+919000066666', 'Demo', 'NO_SHOW', '2026-12-07T07:00:00.000Z', '2026-12-07T07:30:00.000Z', '{}'),
      ('res_legacy_unclassified_2', ?, ?, 'slot_7', 'Legacy User 2', '+919000077777', 'Demo', 'PENDING_CONFIRMATION', '2026-12-07T10:05:00.000Z', '2026-12-07T10:35:00.000Z', '{"source":"old"}')
    `).run(bizId, orgId, bizId, orgId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.counts.demoNoShows).toBe(1);
    expect(report.counts.demoConfirmationsDue).toBe(1);
    expect(report.counts.demoConfirmationsAndNoShows).toBe(2);
    expect(report.excludedUnclassifiedBookingCount).toBe(2);
    expect(report.excludedTestBookingCount).toBe(2);
    expect(report.warnings.some((w) => w.includes('EXCLUDED_UNCLASSIFIED_BOOKINGS'))).toBe(true);

    const ids = report.recommendations.map((r) => r.evidence.recordId);
    expect(ids).toContain('res_real_noshow');
    expect(ids).toContain('res_real_pending_due');
    expect(ids).not.toContain('res_test_noshow');
    expect(ids).not.toContain('res_sim_pending');
    expect(ids).not.toContain('res_legacy_unclassified_1');
    expect(ids).not.toContain('res_legacy_unclassified_2');
  });

  it('4. detects an overdue application/document task only when its joined universal order is is_test = 0', async () => {
    const db = getDb();

    // REAL order + overdue APPLICATION_DOCUMENTS task (created 30h ago, SLA 24h) -> MUST detect
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, is_test
      ) VALUES ('uord_real_app', ?, ?, 'off_bootcamp', 'Hidden Applicant', '+919111122222', 2500000, 'INR', 'PAYMENT_PENDING', 0)
    `).run(bizId, orgId);
    db.prepare(`
      INSERT INTO fulfillment_tasks (
        id, order_id, business_id, organization_id, title, fulfillment_type, sla_hours, state, created_at
      ) VALUES (
        'ft_overdue_app', 'uord_real_app', ?, ?, 'Verify Admission Documents', 'APPLICATION_DOCUMENTS', 24, 'PENDING', '2026-12-06 00:00:00'
      )
    `).run(bizId, orgId);

    // TEST order + overdue task -> MUST exclude because universal_orders.is_test = 1
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, is_test
      ) VALUES ('uord_test_app', ?, ?, 'off_bootcamp', 'Test Applicant', '+919111133333', 2500000, 'INR', 'PAYMENT_PENDING', 1)
    `).run(bizId, orgId);
    db.prepare(`
      INSERT INTO fulfillment_tasks (
        id, order_id, business_id, organization_id, title, fulfillment_type, sla_hours, state, created_at
      ) VALUES (
        'ft_test_app', 'uord_test_app', ?, ?, 'Verify Admission Documents', 'APPLICATION_DOCUMENTS', 24, 'BLOCKED', '2026-12-06 00:00:00'
      )
    `).run(bizId, orgId);

    // REAL order + non-application SHIPMENT task -> MUST exclude
    db.prepare(`
      INSERT INTO fulfillment_tasks (
        id, order_id, business_id, organization_id, title, fulfillment_type, sla_hours, state, created_at
      ) VALUES (
        'ft_non_app', 'uord_real_app', ?, ?, 'Ship Study Kit', 'SHIPMENT', 12, 'PENDING', '2026-12-06 00:00:00'
      )
    `).run(bizId, orgId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.counts.overdueApplicationTasks).toBe(1);
    const rec = report.recommendations.find((r) => r.category === 'OVERDUE_APPLICATION_TASK');
    expect(rec?.evidence.recordId).toBe('ft_overdue_app');
    expect(rec?.evidence.table).toBe('fulfillment_tasks');
  });

  it('5. detects an expired REAL payment request, excludes TEST requests, and does not label requests without expiry as overdue', async () => {
    const db = getDb();

    // Expired REAL fee request -> MUST detect
    db.prepare(`
      INSERT INTO payment_requests (
        id, business_id, organization_id, offer_description, amount_inr,
        status, classification, is_test, expires_at
      ) VALUES ('pr_expired_real', ?, ?, 'Full Stack Batch Fee', 18000, 'SENT', 'REAL', 0, '2026-12-07 08:00:00')
    `).run(bizId, orgId);

    // REAL fee request with NO expiry -> MUST count as pendingFeeRequests, NOT overdueFeeRequests
    db.prepare(`
      INSERT INTO payment_requests (
        id, business_id, organization_id, offer_description, amount_inr,
        status, classification, is_test, expires_at
      ) VALUES ('pr_no_expiry_real', ?, ?, 'Data Analytics Batch Fee', 15000, 'SENT', 'REAL', 0, NULL)
    `).run(bizId, orgId);

    // Expired TEST fee request -> MUST exclude
    db.prepare(`
      INSERT INTO payment_requests (
        id, business_id, organization_id, offer_description, amount_inr,
        status, classification, is_test, expires_at
      ) VALUES ('pr_expired_test', ?, ?, 'Test Fee', 1000, 'SENT', 'TEST', 1, '2026-12-07 08:00:00')
    `).run(bizId, orgId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.counts.overdueFeeRequests).toBe(1);
    expect(report.counts.pendingFeeRequests).toBe(1);
    const overdueRecs = report.recommendations.filter((r) => r.category === 'OVERDUE_FEE_REQUEST');
    expect(overdueRecs).toHaveLength(1);
    expect(overdueRecs[0].evidence.recordId).toBe('pr_expired_real');
  });

  it('6. surfaces PAYMENT_CLAIMED UPI claims as OWNER_VERIFICATION_REQUIRED and never increments verified cash or exposes UTR/PII', async () => {
    const db = getDb();

    db.prepare(`
      INSERT INTO manual_upi_claims (
        id, organization_id, business_id, payer_name, payer_phone, payer_vpa,
        utr, amount_inr, service_rendered, status, claimed_at, is_test
      ) VALUES (
        'upi_claim_real', ?, ?, 'Secret Student Name', '+919988776655', 'secretstudent@upi',
        'UTR999888777666', 12000, 'UPSC Prelims Fee', 'PAYMENT_CLAIMED', '2026-12-07 09:00:00', 0
      )
    `).run(orgId, bizId);

    // TEST UPI claim -> MUST exclude
    db.prepare(`
      INSERT INTO manual_upi_claims (
        id, organization_id, business_id, utr, amount_inr, status, claimed_at, is_test
      ) VALUES ('upi_claim_test', ?, ?, 'TESTUTR001', 5000, 'PAYMENT_CLAIMED', '2026-12-07 09:00:00', 1)
    `).run(orgId, bizId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.counts.upiClaimsAwaitingVerification).toBe(1);
    const claimRec = report.recommendations.find((r) => r.category === 'UPI_VERIFICATION_REQUIRED');
    expect(claimRec).toBeDefined();
    expect(claimRec?.decision).toBe('OWNER_VERIFICATION_REQUIRED');
    expect(claimRec?.verifiedResult).toEqual({ status: 'SHADOW_ONLY', verifiedCashINR: 0 });
    expect(claimRec?.evidence.recordId).toBe('upi_claim_real');

    const raw = JSON.stringify(report);
    expect(raw).not.toContain('Secret Student Name');
    expect(raw).not.toContain('9988776655');
    expect(raw).not.toContain('secretstudent@upi');
    expect(raw).not.toContain('UTR999888777666');
  });

  it('7. produces source, course, and ownerAssignment summaries strictly from REAL non-test rows', async () => {
    const db = getDb();

    // Sources from REAL customer_journeys
    db.prepare(`
      INSERT INTO customer_journeys (id, organization_id, business_id, visitor_id, stage, first_touch_channel, classification)
      VALUES
      ('jrn_s1', ?, ?, 'v1', 'LEAD', 'YOUTUBE', 'REAL'),
      ('jrn_s2', ?, ?, 'v2', 'QUALIFIED_LEAD', 'YOUTUBE', 'REAL'),
      ('jrn_s3', ?, ?, 'v3', 'LEAD', 'WHATSAPP', 'REAL'),
      ('jrn_s_test', ?, ?, 'v4', 'LEAD', 'TEST_CHANNEL', 'TEST')
    `).run(orgId, bizId, orgId, bizId, orgId, bizId, orgId, bizId);

    // Courses from customer_offers joined to REAL orders/payment_requests
    db.prepare(`
      INSERT INTO customer_offers (id, business_id, organization_id, title, price_minor, currency, active)
      VALUES
      ('off_ai', ?, ?, 'Applied AI Bootcamp', 3500000, 'INR', 1),
      ('off_ds', ?, ?, 'Data Science Pro', 2500000, 'INR', 1)
    `).run(bizId, orgId, bizId, orgId);

    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone, amount_minor, currency, status, is_test
      ) VALUES
      ('uord_c1', ?, ?, 'off_ai', 'H1', '9000000001', 3500000, 'INR', 'PAYMENT_PENDING', 0),
      ('uord_c_test', ?, ?, 'off_ds', 'H2', '9000000002', 2500000, 'INR', 'PAID', 1)
    `).run(bizId, orgId, bizId, orgId);

    db.prepare(`
      INSERT INTO payment_requests (
        id, business_id, organization_id, offer_id, offer_description, amount_inr, status, classification, is_test
      ) VALUES
      ('pr_c1', ?, ?, 'off_ai', 'Applied AI Bootcamp', 35000, 'SENT', 'REAL', 0),
      ('pr_c_test', ?, ?, 'off_ds', 'Data Science Pro', 25000, 'SENT', 'TEST', 1)
    `).run(bizId, orgId, bizId, orgId);

    // Owner assignment from active REAL non-junk sales_pipeline
    db.prepare(`
      INSERT INTO sales_pipeline (id, business_id, organization_id, stage, owner_agent, is_test, is_junk)
      VALUES
      ('sp_o1', ?, ?, 'QUALIFIED', 'intake_triager_1', 0, 0),
      ('sp_o2', ?, ?, 'PROPOSAL_SENT', 'intake_triager_1', 0, 0),
      ('sp_o3', ?, ?, 'CONTACTED', 'admissions_desk_2', 0, 0),
      ('sp_o_test', ?, ?, 'QUALIFIED', 'should_not_appear', 1, 0)
    `).run(bizId, orgId, bizId, orgId, bizId, orgId, bizId, orgId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.sourceBreakdown).toEqual([
      { source: 'YOUTUBE', count: 2 },
      { source: 'WHATSAPP', count: 1 }
    ]);
    expect(report.courseBreakdown).toEqual([
      {
        offerId: 'off_ai',
        courseTitle: 'Applied AI Bootcamp',
        orderCount: 1,
        paymentRequestCount: 1,
        totalRealRecords: 2
      }
    ]);
    expect(report.ownerAssignmentBreakdown).toEqual([
      { ownerAssignment: 'intake_triager_1', count: 2 },
      { ownerAssignment: 'admissions_desk_2', count: 1 }
    ]);
  });

  it('8. rejects cross-tenant business IDs, demo businesses, and non-education verticals', async () => {
    const db = getDb();

    // Cross-tenant attempt (orgId requesting otherBizId owned by otherOrgId)
    await expect(
      AdmissionsShadowEvaluator.evaluate({ organizationId: orgId, businessId: otherBizId })
    ).rejects.toMatchObject({
      code: 'TENANT_NOT_FOUND',
      httpStatus: 404
    });

    // Demo business rejection
    await expect(
      AdmissionsShadowEvaluator.evaluate({ organizationId: orgId, businessId: 'biz_smilekraft_hyd' })
    ).rejects.toMatchObject({
      code: 'DEMO_BUSINESS_REJECTED',
      httpStatus: 404
    });

    // Non-education vertical (dental/retail)
    seedTenant(db, {
      orgId,
      orgSlug: 'inst-alpha',
      bizId: 'biz_retail_only',
      bizName: 'Urban Electronics Store',
      publicSlug: 'urban-electronics',
      verticalId: 'D2C_BRAND',
      verticalName: 'Consumer Electronics Retail'
    });

    await expect(
      AdmissionsShadowEvaluator.evaluate({ organizationId: orgId, businessId: 'biz_retail_only' })
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_VERTICAL',
      httpStatus: 422
    });
  });

  it('9 & 10. asserts all recommendations are SHADOW_ONLY with verifiedCashINR: 0, zero DB mutations, and zero external provider calls', async () => {
    const db = getDb();
    const repo = D1RevenueRepository.getInstance();
    const writeSpy = vi.spyOn(repo, 'executeWrite');
    const batchSpy = vi.spyOn(repo, 'executeBatch');
    const syncExecSpy = vi.spyOn(repo, 'executeSync');

    db.prepare(`
      INSERT INTO customer_journeys (id, organization_id, business_id, visitor_id, stage, first_touch_channel, classification, created_at)
      VALUES ('jrn_99', ?, ?, 'v99', 'LEAD', 'WHATSAPP', 'REAL', '2026-12-07 09:00:00')
    `).run(orgId, bizId);
    db.prepare(`
      INSERT INTO payment_requests (id, business_id, organization_id, offer_description, amount_inr, status, classification, is_test, expires_at)
      VALUES ('pr_99', ?, ?, 'Fee', 10000, 'SENT', 'REAL', 0, '2026-12-07 08:00:00')
    `).run(bizId, orgId);
    db.prepare(`
      INSERT INTO manual_upi_claims (id, organization_id, business_id, utr, amount_inr, status, claimed_at, is_test)
      VALUES ('upi_99', ?, ?, 'UTR99', 5000, 'PAYMENT_CLAIMED', '2026-12-07 09:10:00', 0)
    `).run(orgId, bizId);

    const beforeCounts = {
      outbound: (db.prepare('SELECT COUNT(*) as c FROM outbound_action_ledger').get() as any).c,
      revenue: (db.prepare('SELECT COUNT(*) as c FROM revenue_records').get() as any).c,
      paymentReq: (db.prepare('SELECT COUNT(*) as c FROM payment_requests').get() as any).c,
      pipeline: (db.prepare('SELECT COUNT(*) as c FROM sales_pipeline').get() as any).c,
      journeys: (db.prepare('SELECT COUNT(*) as c FROM customer_journeys').get() as any).c
    };

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.mode).toBe('SHADOW_ONLY');
    expect(report.readOnly).toBe(true);
    expect(report.externalMessagesSent).toBe(0);
    expect(report.paymentMutations).toBe(0);
    expect(report.pipelineMutations).toBe(0);
    expect(report.revenueMutations).toBe(0);
    expect(report.recommendations.length).toBe(3);

    for (const rec of report.recommendations) {
      expect(rec.estimatedQuotaAndCashCostINR).toBe(0);
      expect(rec.verifiedResult).toEqual({
        status: 'SHADOW_ONLY',
        verifiedCashINR: 0
      });
    }

    expect(writeSpy).not.toHaveBeenCalled();
    expect(batchSpy).not.toHaveBeenCalled();
    expect(syncExecSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    const afterCounts = {
      outbound: (db.prepare('SELECT COUNT(*) as c FROM outbound_action_ledger').get() as any).c,
      revenue: (db.prepare('SELECT COUNT(*) as c FROM revenue_records').get() as any).c,
      paymentReq: (db.prepare('SELECT COUNT(*) as c FROM payment_requests').get() as any).c,
      pipeline: (db.prepare('SELECT COUNT(*) as c FROM sales_pipeline').get() as any).c,
      journeys: (db.prepare('SELECT COUNT(*) as c FROM customer_journeys').get() as any).c
    };
    expect(afterCounts).toEqual(beforeCounts);
  });

  it('11. owner-only GET /api/v1/owner/admissions-shadow enforces auth (401), tenant isolation (404), vertical check (422), and 503 on storage error', async () => {
    // 1. Unauthenticated request in test mode -> 401
    const unauthTestRes = await app.request(`/api/v1/owner/admissions-shadow?businessId=${bizId}`);
    expect(unauthTestRes.status).toBe(401);

    // 2. Unauthenticated request in production mode -> 401
    process.env.NODE_ENV = 'production';
    process.env.RENDER = 'true';
    process.env.OWNER_API_KEY = 'prod_owner_secret_key_for_test_12345';
    const unauthProdRes = await app.request(`/api/v1/owner/admissions-shadow?businessId=${bizId}`);
    expect(unauthProdRes.status).toBe(401);
    process.env.NODE_ENV = 'test';
    delete process.env.RENDER;

    // 3. Authenticated owner cannot read another tenant's business (even if organizationId query param is spoofed!)
    const crossTenantRes = await app.request(
      `/api/v1/owner/admissions-shadow?businessId=${otherBizId}&organizationId=${otherOrgId}`,
      {
        headers: {
          'x-user-id': 'usr_owner_alpha',
          'x-organization-id': orgId
        }
      }
    );
    expect(crossTenantRes.status).toBe(404);

    // 4. Missing businessId -> 400 (no default tenant fallback)
    const missingBizRes = await app.request('/api/v1/owner/admissions-shadow', {
      headers: {
        'x-user-id': 'usr_owner_alpha',
        'x-organization-id': orgId
      }
    });
    expect(missingBizRes.status).toBe(400);

    // 5. Unsupported vertical -> 422
    const db = getDb();
    seedTenant(db, {
      orgId,
      orgSlug: 'inst-alpha',
      bizId: 'biz_dental_blocked',
      bizName: 'Smile Care Dental',
      publicSlug: 'smile-care-dental',
      verticalId: 'HEALTHCARE_DENTAL',
      verticalName: 'Dental Clinic'
    });
    const badVerticalRes = await app.request('/api/v1/owner/admissions-shadow?businessId=biz_dental_blocked', {
      headers: {
        'x-user-id': 'usr_owner_alpha',
        'x-organization-id': orgId
      }
    });
    expect(badVerticalRes.status).toBe(422);

    // 6. Valid authenticated owner request -> 200 with SHADOW_ONLY report (and ignores persist=true)
    const okRes = await app.request(`/api/v1/owner/admissions-shadow?businessId=${bizId}&persist=true`, {
      headers: {
        'x-user-id': 'usr_owner_alpha',
        'x-organization-id': orgId
      }
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as any;
    expect(okJson.success).toBe(true);
    expect(okJson.data.mode).toBe('SHADOW_ONLY');
    expect(okJson.data.readOnly).toBe(true);
    expect(okJson.data.businessId).toBe(bizId);
    expect(okJson.data.organizationId).toBe(orgId);

    // 7. Storage failure -> truthful 503
    const querySpy = vi
      .spyOn(D1RevenueRepository.getInstance(), 'queryOne')
      .mockRejectedValueOnce(new Error('D1_DURABLE_READ_UNAVAILABLE: simulated outage'));
    const outageRes = await app.request(`/api/v1/owner/admissions-shadow?businessId=${bizId}`, {
      headers: {
        'x-user-id': 'usr_owner_alpha',
        'x-organization-id': orgId
      }
    });
    expect(outageRes.status).toBe(503);
    querySpy.mockRestore();
  });

  it('12. booking provenance: server-derived classification / is_test overrides conflicting caller-supplied metadata', async () => {
    const availRes = await app.request(`/api/v1/public/availability?businessId=${bizId}`);
    expect(availRes.status).toBe(200);
    const availJson = (await availRes.json()) as any;
    const slots = availJson.data.slots;
    expect(slots.length).toBeGreaterThanOrEqual(3);

    // Case A: x-test-mode: true + spoofed metadata { classification: 'REAL', is_test: 0, intakeSource: 'SPOOF' }
    const testBookingRes = await app.request('/api/v1/public/booking', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-mode': 'true'
      },
      body: JSON.stringify({
        businessId: bizId,
        slotId: slots[0].slotId,
        customerName: 'Spoof Attacker',
        customerContact: '+919800011111',
        serviceTitle: 'Demo Session',
        classification: 'REAL',
        metadata: {
          classification: 'REAL',
          is_test: 0,
          intakeSource: 'SPOOFED_SOURCE',
          utmSource: 'youtube'
        }
      })
    });
    expect(testBookingRes.status).toBe(201);
    const testBookingJson = (await testBookingRes.json()) as any;
    const db = getDb();
    const rowA = db
      .prepare('SELECT metadata_json FROM booking_reservations WHERE id = ?')
      .get(testBookingJson.data.reservationId) as any;
    const metaA = JSON.parse(rowA.metadata_json);
    expect(metaA.classification).toBe('TEST');
    expect(metaA.is_test).toBe(1);
    expect(metaA.intakeSource).toBe('PUBLIC_BOOKING');
    expect(metaA.utmSource).toBe('youtube');

    // Case B: explicit classification: 'SIMULATED' + spoofed metadata { classification: 'REAL', is_test: 0 }
    const simBookingRes = await app.request('/api/v1/public/booking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        businessId: bizId,
        slotId: slots[1].slotId,
        customerName: 'Sim Student',
        customerContact: '+919800022222',
        serviceTitle: 'Demo Session',
        classification: 'SIMULATED',
        metadata: {
          classification: 'REAL',
          is_test: 0,
          intakeSource: 'ADMIN_OVERRIDE'
        }
      })
    });
    expect(simBookingRes.status).toBe(201);
    const simBookingJson = (await simBookingRes.json()) as any;
    const rowB = db
      .prepare('SELECT metadata_json FROM booking_reservations WHERE id = ?')
      .get(simBookingJson.data.reservationId) as any;
    const metaB = JSON.parse(rowB.metadata_json);
    expect(metaB.classification).toBe('SIMULATED');
    expect(metaB.is_test).toBe(1);
    expect(metaB.intakeSource).toBe('PUBLIC_BOOKING');

    // Case C: normal REAL public booking + spoofed metadata { classification: 'TEST', is_test: 1 } -> server sets REAL/0
    const realBookingRes = await app.request('/api/v1/public/booking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        businessId: bizId,
        slotId: slots[2].slotId,
        customerName: 'Real Student',
        customerContact: '+919800033333',
        serviceTitle: 'Demo Session',
        metadata: {
          classification: 'TEST',
          is_test: 1,
          intakeSource: 'FAKE'
        }
      })
    });
    expect(realBookingRes.status).toBe(201);
    const realBookingJson = (await realBookingRes.json()) as any;
    const rowC = db
      .prepare('SELECT metadata_json FROM booking_reservations WHERE id = ?')
      .get(realBookingJson.data.reservationId) as any;
    const metaC = JSON.parse(rowC.metadata_json);
    expect(metaC.classification).toBe('REAL');
    expect(metaC.is_test).toBe(0);
    expect(metaC.intakeSource).toBe('PUBLIC_BOOKING');
  });

  it('13. pure evaluateAdmissionsSnapshot + CLI CSV/JSON adapter shares exact deterministic leak rules with zero DB writes and zero PII output', async () => {
    const reportFromPure = evaluateAdmissionsSnapshot({
      business: {
        organizationId: 'org_csv',
        businessId: 'biz_csv_inst',
        businessName: 'Hyderabad Coding Hub',
        verticalId: 'EDUCATION_COACHING',
        verticalName: 'Coaching & Training',
        killSwitchActive: true,
        killSwitchReason: 'OWNER_PAUSED'
      },
      now: NOW_ISO,
      journeys: [
        {
          id: 'csv_j1',
          stage: 'LEAD',
          classification: 'REAL',
          firstTouchChannel: 'INSTAGRAM',
          createdAt: '2026-12-07T09:00:00.000Z',
          feeAmountINR: 22000
        }
      ],
      feeRequests: [
        {
          id: 'csv_pr1',
          amountINR: 15000,
          status: 'SENT',
          classification: 'REAL',
          isTest: 0,
          expiresAt: '2026-12-07T08:00:00.000Z'
        },
        {
          id: 'csv_pr_no_exp',
          amountINR: 12000,
          status: 'SENT',
          classification: 'REAL',
          isTest: 0,
          expiresAt: null
        }
      ],
      upiClaims: [
        {
          id: 'csv_upi1',
          amountINR: 8000,
          status: 'PAYMENT_CLAIMED',
          claimedAt: '2026-12-07T09:30:00.000Z',
          isTest: 0
        }
      ]
    });

    expect(reportFromPure.killSwitchActive).toBe(true);
    expect(reportFromPure.warnings.some((w) => w.includes('KILL_SWITCH_ACTIVE'))).toBe(true);
    expect(reportFromPure.counts.unansweredEnquiries).toBe(1);
    expect(reportFromPure.counts.overdueFeeRequests).toBe(1);
    expect(reportFromPure.counts.pendingFeeRequests).toBe(1);
    expect(reportFromPure.counts.upiClaimsAwaitingVerification).toBe(1);
    expect(reportFromPure.feeAtRiskSummary.declaredFeeAtRiskINR).toBe(45000);
    expect(reportFromPure.feeAtRiskSummary.recordsWithDeclaredFeeCount).toBe(3);

    // Verify CLI helper functions parse CSV safely and strip PII
    const { parseCsvRows, buildSnapshotFromRecords, renderMarkdownLeakAudit } = await import(
      '../../../../scripts/admissions-leak-audit.mjs'
    );
    const sampleCsv = [
      'record_type,id,stage,status,created_at,expires_at,start_time,source,fee_amount_inr,classification,is_test,customer_name,customer_phone,utr',
      'ENQUIRY,e_101,LEAD,,2026-12-07T09:10:00.000Z,,,WHATSAPP,20000,REAL,0,Ananya PII,+919999900000,',
      'DEMO,d_102,,NO_SHOW,, ,2026-12-07T08:00:00.000Z,YOUTUBE,,REAL,0,Rahul PII,+918888800000,',
      'DEMO,d_103,,NO_SHOW,, ,2026-12-07T08:00:00.000Z,YOUTUBE,,,,,',
      'FEE_DUE,f_104,,SENT,,2026-12-07T07:00:00.000Z,,DIRECT,18000,REAL,0,Kiran PII,,',
      'UPI_CLAIM,u_105,,PAYMENT_CLAIMED,2026-12-07T09:20:00.000Z,,,DIRECT,5000,REAL,0,Meera PII,,UTRSECRET12345'
    ].join('\n');

    const rows = parseCsvRows(sampleCsv);
    const snapshot = buildSnapshotFromRecords(rows, {
      now: NOW_ISO,
      businessName: 'Anonymized Pilot Institute'
    });
    const cliReport = evaluateAdmissionsSnapshot(snapshot);
    const md = renderMarkdownLeakAudit(cliReport);

    expect(cliReport.counts.unansweredEnquiries).toBe(1);
    expect(cliReport.counts.demoNoShows).toBe(1);
    expect(cliReport.excludedUnclassifiedBookingCount).toBe(1);
    expect(cliReport.counts.overdueFeeRequests).toBe(1);
    expect(cliReport.counts.upiClaimsAwaitingVerification).toBe(1);
    expect(cliReport.feeAtRiskSummary.declaredFeeAtRiskINR).toBe(43000);

    expect(md).toContain('# Admissions Leak Audit Summary (SHADOW_ONLY)');
    expect(md).toContain('₹43,000');
    expect(md).not.toContain('Ananya PII');
    expect(md).not.toContain('9999900000');
    expect(md).not.toContain('UTRSECRET12345');
  });

  it('14. production public booking & checkout ALWAYS persist REAL (is_test=0) even when caller sends x-test-mode or classification=TEST/SIMULATED', async () => {
    const db = getDb();
    db.prepare(`
      INSERT INTO customer_offers (id, business_id, organization_id, title, description, price_minor, currency, billing_model, active)
      VALUES ('off_prod_demo', ?, ?, 'AI Engineering Cohort', 'Cohort seat', 2500000, 'INR', 'ONE_TIME', 1)
    `).run(bizId, orgId);

    const availRes = await app.request(`/api/v1/public/availability?businessId=${bizId}`);
    expect(availRes.status).toBe(200);
    const availJson = (await availRes.json()) as any;
    const slots = availJson.data.slots;
    expect(slots.length).toBeGreaterThanOrEqual(3);

    // Switch runtime to production mode
    process.env.NODE_ENV = 'production';
    process.env.RENDER = 'true';

    // 1. Production public booking attacker tries x-test-mode: true + classification: 'TEST' + spoofed metadata
    const prodBookRes1 = await app.request('/api/v1/public/booking', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-mode': 'true'
      },
      body: JSON.stringify({
        businessId: bizId,
        slotId: slots[0].slotId,
        customerName: 'Real Prospect 1',
        customerContact: '+919811100001',
        serviceTitle: 'Demo Session',
        classification: 'TEST',
        metadata: {
          classification: 'TEST',
          is_test: 1,
          isTest: true,
          intakeSource: 'FAKE_INTERNAL'
        }
      })
    });
    expect(prodBookRes1.status).toBe(201);
    const prodBookJson1 = (await prodBookRes1.json()) as any;
    const row1 = db
      .prepare('SELECT metadata_json FROM booking_reservations WHERE id = ?')
      .get(prodBookJson1.data.reservationId) as any;
    const meta1 = JSON.parse(row1.metadata_json);
    expect(meta1.classification).toBe('REAL');
    expect(meta1.is_test).toBe(0);
    expect(meta1.isTest).toBeUndefined();
    expect(meta1.intakeSource).toBe('PUBLIC_BOOKING');

    // 2. Production public booking caller tries classification: 'SIMULATED'
    const prodBookRes2 = await app.request('/api/v1/public/booking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        businessId: bizId,
        slotId: slots[1].slotId,
        customerName: 'Real Prospect 2',
        customerContact: '+919811100002',
        serviceTitle: 'Demo Session',
        classification: 'SIMULATED'
      })
    });
    expect(prodBookRes2.status).toBe(201);
    const prodBookJson2 = (await prodBookRes2.json()) as any;
    const row2 = db
      .prepare('SELECT metadata_json FROM booking_reservations WHERE id = ?')
      .get(prodBookJson2.data.reservationId) as any;
    const meta2 = JSON.parse(row2.metadata_json);
    expect(meta2.classification).toBe('REAL');
    expect(meta2.is_test).toBe(0);
    expect(meta2.intakeSource).toBe('PUBLIC_BOOKING');

    // 3. Production public checkout with slotId + x-test-mode: true + classification: 'TEST'
    // Keep NODE_ENV='production' (isProduction() === true) while clearing RENDER so SQLite test harness can persist universal_orders
    delete process.env.RENDER;
    const prodCheckoutRes = await app.request('/api/v1/public/checkout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-test-mode': 'true'
      },
      body: JSON.stringify({
        businessId: bizId,
        offerId: 'off_prod_demo',
        slotId: slots[2].slotId,
        customerName: 'Real Checkout Prospect',
        customerPhone: '+919811100003',
        classification: 'TEST',
        paymentMethod: 'AUTO',
        metadata: {
          classification: 'TEST',
          is_test: 1,
          isTest: true
        }
      })
    });
    expect([201, 502]).toContain(prodCheckoutRes.status);
    const orderRow = db
      .prepare('SELECT is_test, metadata_json FROM universal_orders WHERE business_id = ? AND customer_phone = ?')
      .get(bizId, '+919811100003') as any;
    expect(orderRow).toBeDefined();
    expect(orderRow.is_test).toBe(0);
    const orderMeta = JSON.parse(orderRow.metadata_json);
    expect(orderMeta.classification).toBe('REAL');
    expect(orderMeta.is_test).toBe(0);
    expect(orderMeta.isTest).toBeUndefined();

    const checkoutBookingRow = db
      .prepare('SELECT metadata_json FROM booking_reservations WHERE business_id = ? AND customer_contact = ?')
      .get(bizId, '+919811100003') as any;
    expect(checkoutBookingRow).toBeDefined();
    const checkoutBookingMeta = JSON.parse(checkoutBookingRow.metadata_json);
    expect(checkoutBookingMeta.classification).toBe('REAL');
    expect(checkoutBookingMeta.is_test).toBe(0);
    expect(checkoutBookingMeta.intakeSource).toBe('PUBLIC_CHECKOUT');

    // 4. Verify the real booking CANNOT hide from shadow evaluator reporting if it becomes NO_SHOW
    db.prepare(`UPDATE booking_reservations SET status = 'NO_SHOW' WHERE id = ?`).run(
      prodBookJson1.data.reservationId
    );
    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });
    expect(report.counts.demoNoShows).toBe(1);
    expect(report.excludedTestBookingCount).toBe(0);
    expect(report.recommendations.some((r) => r.evidence.recordId === prodBookJson1.data.reservationId)).toBe(true);

    // 5. In production, deriveBookingProvenance fails closed unless explicit internal helper is used
    expect(
      deriveBookingProvenance({
        intakeSource: 'PUBLIC_BOOKING',
        trustedInternalTestPath: true,
        testHeaderValue: 'true',
        explicitClassification: 'TEST'
      })
    ).toEqual({
      classification: 'REAL',
      is_test: 0,
      intakeSource: 'PUBLIC_BOOKING'
    });
    expect(createTrustedInternalBookingProvenance('TEST', 'INTERNAL_TEST')).toEqual({
      classification: 'TEST',
      is_test: 1,
      intakeSource: 'INTERNAL_TEST'
    });

    process.env.NODE_ENV = 'test';
    delete process.env.RENDER;
  });

  it('15. separates expected_revenue_inr forecast from declaredFeeExposureINR, deduplicates related leak records, and separates all 3 financial fields in JSON & Markdown', async () => {
    const db = getDb();

    // Student 1: appears in overdue follow-up (with expected_revenue_inr = 50000 ONLY),
    // overdue application task (order uord_s1 = 30000 INR), overdue payment_request (lead_id = jrn_stu1 = 30000 INR),
    // and manual_upi_claims (journey_id = jrn_stu1, invoice_ref = pr_stu1 = 30000 INR) -> MUST deduplicate to 30000!
    db.prepare(`
      INSERT INTO customer_journeys (
        id, organization_id, business_id, visitor_id, stage, first_touch_channel, classification, created_at
      ) VALUES ('jrn_stu1', ?, ?, 'v_s1', 'QUALIFIED_LEAD', 'WHATSAPP', 'REAL', '2026-12-06 08:00:00')
    `).run(orgId, bizId);

    db.prepare(`
      INSERT INTO sales_pipeline (
        id, business_id, organization_id, journey_id, stage, owner_agent, next_action_at,
        expected_revenue_inr, is_test, is_junk
      ) VALUES ('sp_stu1', ?, ?, 'jrn_stu1', 'PROPOSAL_SENT', 'counsellor_a', '2026-12-07 08:00:00', 50000, 0, 0)
    `).run(bizId, orgId);

    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, metadata_json, is_test
      ) VALUES (
        'uord_stu1', ?, ?, 'off_fsd', 'Hidden Student 1', '+919700000001',
        3000000, 'INR', 'PAYMENT_PENDING', ?, 0
      )
    `).run(bizId, orgId, JSON.stringify({ journeyId: 'jrn_stu1' }));

    db.prepare(`
      INSERT INTO fulfillment_tasks (
        id, order_id, business_id, organization_id, title, fulfillment_type, sla_hours, state, created_at
      ) VALUES ('ft_stu1', 'uord_stu1', ?, ?, 'Verify Docs', 'APPLICATION_DOCUMENTS', 24, 'PENDING', '2026-12-05 08:00:00')
    `).run(bizId, orgId);

    db.prepare(`
      INSERT INTO payment_requests (
        id, business_id, organization_id, journey_id, offer_description, amount_inr,
        status, classification, is_test, expires_at
      ) VALUES ('pr_stu1', ?, ?, 'jrn_stu1', 'FSD Fee', 30000, 'SENT', 'REAL', 0, '2026-12-07 07:00:00')
    `).run(bizId, orgId);

    db.prepare(`
      INSERT INTO manual_upi_claims (
        id, organization_id, business_id, journey_id, invoice_ref, utr, amount_inr, status, claimed_at, is_test
      ) VALUES ('upi_stu1', ?, ?, 'jrn_stu1', 'pr_stu1', 'UTR_DUP_1', 30000, 'PAYMENT_CLAIMED', '2026-12-07 09:00:00', 0)
    `).run(orgId, bizId);

    // Student 2: distinct overdue payment request (18000 INR) + open non-overdue pipeline forecast (25000 INR)
    db.prepare(`
      INSERT INTO sales_pipeline (
        id, business_id, organization_id, stage, owner_agent, next_action_at,
        expected_revenue_inr, is_test, is_junk
      ) VALUES ('sp_stu2_open', ?, ?, 'QUALIFIED', 'counsellor_b', '2026-12-08 08:00:00', 25000, 0, 0)
    `).run(bizId, orgId);

    db.prepare(`
      INSERT INTO payment_requests (
        id, business_id, organization_id, offer_description, amount_inr,
        status, classification, is_test, expires_at
      ) VALUES ('pr_stu2', ?, ?, 'Data Analytics Fee', 18000, 'SENT', 'REAL', 0, '2026-12-07 07:00:00')
    `).run(bizId, orgId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    // (i) expected_revenue_inr NEVER leaks into MISSED_FOLLOW_UP.declaredFeeAmountINR
    const missedFollowUpRec = report.recommendations.find((r) => r.category === 'MISSED_FOLLOW_UP');
    expect(missedFollowUpRec).toBeDefined();
    expect(missedFollowUpRec?.declaredFeeAmountINR).toBeUndefined();

    // (ii) Deduplicated declared fee exposure = 30000 (Student 1 collapsed across task+fee+UPI) + 18000 (Student 2) = 48000 (NOT 108000 or 158000!)
    expect(report.declaredFeeExposureINR).toBe(48000);
    expect(report.feeAtRiskSummary.declaredFeeExposureINR).toBe(48000);
    expect(report.feeAtRiskSummary.declaredFeeAtRiskINR).toBe(48000);
    expect(report.feeAtRiskSummary.deduplicatedEntityCount).toBe(2);
    expect(report.feeAtRiskSummary.deduplicatedRecordsCollapsedCount).toBe(2);

    // (iii) Forecast value & verified cash are strictly separated
    expect(report.expectedPipelineValueINR).toBe(75000); // 50000 + 25000
    expect(report.expectedPipelineSummary).toEqual({
      expectedPipelineValueINR: 75000,
      activePipelineRowsWithForecastCount: 2,
      isForecastEstimateOnly: true,
      includedInDeclaredFees: false,
      includedInVerifiedCash: false
    });
    expect(report.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 0,
      verifiedCollectedCashINR: 0,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });

    // Also verify CSV/JSON CLI adapter + Markdown output separation & deduplication
    const { parseCsvRows, buildSnapshotFromRecords, renderMarkdownLeakAudit } = await import(
      '../../../../scripts/admissions-leak-audit.mjs'
    );
    const csv = [
      'record_type,id,journey_id,order_id,student_key,stage,status,created_at,due_at,expires_at,fee_amount_inr,expected_revenue_inr,classification,is_test',
      'FOLLOW_UP,sp_c1,j_1,,stu_1,QUALIFIED,,2026-12-07T06:00:00.000Z,2026-12-07T08:00:00.000Z,,,60000,REAL,0',
      'FEE_DUE,pr_c1,j_1,ord_1,stu_1,,SENT,2026-12-07T06:00:00.000Z,,2026-12-07T08:00:00.000Z,22000,,REAL,0',
      'UPI_CLAIM,upi_c1,j_1,ord_1,stu_1,,PAYMENT_CLAIMED,2026-12-07T09:00:00.000Z,,,22000,,REAL,0',
      'FEE_DUE,pr_c2,j_2,ord_2,stu_2,,SENT,2026-12-07T06:00:00.000Z,,2026-12-07T08:00:00.000Z,12000,,REAL,0'
    ].join('\n');

    const cliSnapshot = buildSnapshotFromRecords(parseCsvRows(csv), { now: NOW_ISO });
    const cliReport = evaluateAdmissionsSnapshot(cliSnapshot);
    expect(cliReport.declaredFeeExposureINR).toBe(34000); // 22000 + 12000 (not 44000, not 104000)
    expect(cliReport.expectedPipelineValueINR).toBe(60000);
    expect(cliReport.verifiedBaseline.verifiedCollectedCashINR).toBe(0);

    const md = renderMarkdownLeakAudit(cliReport);
    expect(md).toContain('## Financial Integrity Separation (Strict Non-Mixing)');
    expect(md).toContain('AUTHORITATIVE_VERIFIED_REVENUE_RECORDS');
    expect(md).toContain('Declared Fee Exposure (explicit fee records only): **₹34,000**');
    expect(md).toContain('Expected Pipeline Value (forecast/estimate label only): **₹60,000**');
  });

  it('16. computes verifiedBaseline strictly from authoritative revenue_records & PAID is_test=0 universal_orders while ignoring unpaid, PAYMENT_PENDING, PAYMENT_CLAIMED, and TEST/SIMULATED rows', async () => {
    const db = getDb();

    // Non-cash / unverified / test rows that MUST NEVER increment verifiedBaseline:
    // 1. Unpaid universal_orders (CHECKOUT, PAYMENT_PENDING, CANCELLED)
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, is_test
      ) VALUES
      ('uord_unpaid_1', ?, ?, 'off_1', 'Student U1', '+919600000001', 2000000, 'INR', 'CHECKOUT', 0),
      ('uord_pending_1', ?, ?, 'off_1', 'Student U2', '+919600000002', 2000000, 'INR', 'PAYMENT_PENDING', 0),
      ('uord_cancelled_1', ?, ?, 'off_1', 'Student U3', '+919600000003', 2000000, 'INR', 'CANCELLED', 0),
      ('uord_paid_test_1', ?, ?, 'off_1', 'Test Paid', '+919600000004', 2000000, 'INR', 'PAID', 1),
      ('uord_paid_sim_meta', ?, ?, 'off_1', 'Sim Paid', '+919600000005', 2000000, 'INR', 'PAID', 0)
    `).run(bizId, orgId, bizId, orgId, bizId, orgId, bizId, orgId, bizId, orgId);
    db.prepare(`UPDATE universal_orders SET metadata_json = ? WHERE id = 'uord_paid_sim_meta'`).run(
      JSON.stringify({ classification: 'SIMULATED', is_test: 1 })
    );

    // 2. PAYMENT_PENDING payment_requests
    db.prepare(`
      INSERT INTO payment_requests (
        id, business_id, organization_id, offer_description, amount_inr,
        status, classification, is_test, expires_at
      ) VALUES ('pr_pending_link', ?, ?, 'Course Link', 20000, 'PAYMENT_PENDING', 'REAL', 0, '2026-12-07 08:00:00')
    `).run(bizId, orgId);

    // 3. PAYMENT_CLAIMED manual UPI claim
    db.prepare(`
      INSERT INTO manual_upi_claims (
        id, organization_id, business_id, utr, amount_inr, status, claimed_at, is_test
      ) VALUES ('upi_claimed_noncash', ?, ?, 'UTR_NONCASH_01', 20000, 'PAYMENT_CLAIMED', '2026-12-07 09:00:00', 0)
    `).run(orgId, bizId);

    // 4. Unverified or TEST/SIMULATED revenue_records + cross-tenant revenue_records
    db.prepare(`
      INSERT INTO revenue_records (
        id, organization_id, business_id, revenue_type, source, transaction_id,
        amount_inr, currency, verified, verification_method, classification
      ) VALUES
      ('rev_unverified', ?, ?, 'PAYMENT_CAPTURE', 'RAZORPAY_WEBHOOK', 'tx_unver', 20000, 'INR', 0, 'RAZORPAY_WEBHOOK', 'REAL'),
      ('rev_test', ?, ?, 'PAYMENT_CAPTURE', 'RAZORPAY_WEBHOOK', 'tx_test', 20000, 'INR', 1, 'RAZORPAY_WEBHOOK', 'TEST'),
      ('rev_sim', ?, ?, 'PAYMENT_CAPTURE', 'RAZORPAY_WEBHOOK', 'tx_sim', 20000, 'INR', 1, 'RAZORPAY_WEBHOOK', 'SIMULATED'),
      ('rev_other_tenant', ?, ?, 'PAYMENT_CAPTURE', 'RAZORPAY_WEBHOOK', 'tx_other', 99000, 'INR', 1, 'RAZORPAY_WEBHOOK', 'REAL')
    `).run(orgId, bizId, orgId, bizId, orgId, bizId, otherOrgId, otherBizId);

    const baselineZeroReport = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });
    expect(baselineZeroReport.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 0,
      verifiedCollectedCashINR: 0,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });
    // Recommendations stay SHADOW_ONLY with verifiedCashINR: 0
    for (const rec of baselineZeroReport.recommendations) {
      expect(rec.verifiedResult).toEqual({ status: 'SHADOW_ONLY', verifiedCashINR: 0 });
    }

    // Now add 1 authoritative REAL verified revenue_record linked to 1 PAID is_test=0 universal_order,
    // plus 1 OWNER_CONFIRMED manual verified revenue_record -> should report count=2 and cash=43000 (deduplicated!).
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, payment_provider, provider_payment_id, is_test
      ) VALUES (
        'uord_paid_real_1', ?, ?, 'off_1', 'Verified Student 1', '+919600000010',
        2500000, 'INR', 'PAID', 'RAZORPAY', 'pay_real_001', 0
      )
    `).run(bizId, orgId);

    db.prepare(`
      INSERT INTO revenue_records (
        id, organization_id, business_id, revenue_type, source, transaction_id,
        amount_inr, currency, verified, verification_method, classification
      ) VALUES
      ('rev_real_1', ?, ?, 'PAYMENT_CAPTURE', 'RAZORPAY_WEBHOOK', 'pay_real_001', 25000, 'INR', 1, 'RAZORPAY_WEBHOOK', 'REAL'),
      ('rev_manual_2', ?, ?, 'DIRECT_SALES', 'MANUAL_VERIFIED', 'UTR_BANK_CONFIRMED_2', 18000, 'INR', 1, 'OWNER_MANUAL', 'OWNER_CONFIRMED')
    `).run(orgId, bizId, orgId, bizId);

    const verifiedReport = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });
    expect(verifiedReport.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 2,
      verifiedCollectedCashINR: 43000,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });
    expect(verifiedReport.declaredFeeExposureINR).toBe(40000); // 20000 (expired link) + 20000 (UPI claim)
    for (const rec of verifiedReport.recommendations) {
      expect(rec.verifiedResult).toEqual({ status: 'SHADOW_ONLY', verifiedCashINR: 0 });
    }
  });

  it('17. excludes zero-value and non-positive PAID universal_orders (amount_minor <= 0) from verifiedPaidAdmissionsCount and verifiedCollectedCashINR while counting positive PAID orders', async () => {
    const db = getDb();

    // Free / non-positive PAID orders (e.g., free registrations or invalid <=0 amounts) must NOT count as paid admissions
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, payment_provider, provider_payment_id, is_test
      ) VALUES
      ('uord_paid_free_zero', ?, ?, 'off_1', 'Free Registrant', '+919600000021', 0, 'INR', 'PAID', 'FREE', 'free_001', 0),
      ('uord_paid_negative', ?, ?, 'off_1', 'Negative Order', '+919600000022', -500, 'INR', 'PAID', 'MANUAL', 'neg_001', 0)
    `).run(bizId, orgId, bizId, orgId);

    const freeOnlyReport = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });
    expect(freeOnlyReport.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 0,
      verifiedCollectedCashINR: 0,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });

    const freeSnapshotReport = evaluateAdmissionsSnapshot({
      business: {
        businessId: bizId,
        organizationId: orgId,
        name: 'Summit Academy',
        publicSlug: 'summit-academy',
        verticalId: 'coaching',
        verticalName: 'Coaching'
      },
      now: NOW_ISO,
      leads: [],
      conversations: [],
      paymentRequests: [],
      manualUpiClaims: [],
      callbacks: [],
      revenueRecords: [],
      paidOrders: [
        { id: 'uord_paid_free_zero', amountMinor: 0, status: 'PAID', paymentProvider: 'FREE', isTest: 0 },
        { id: 'uord_paid_negative', amountMinor: -500, status: 'PAID', paymentProvider: 'MANUAL', isTest: 0 },
        { id: 'uord_paid_null', amountMinor: null, status: 'PAID', paymentProvider: 'FREE', isTest: 0 }
      ]
    });
    expect(freeSnapshotReport.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 0,
      verifiedCollectedCashINR: 0,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });

    // Now add 1 positive PAID universal_order (amount_minor > 0): must count toward verifiedPaidAdmissionsCount
    // while verifiedCollectedCashINR still derives strictly from verified revenue_records.
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, payment_provider, provider_payment_id, is_test
      ) VALUES (
        'uord_paid_positive_only', ?, ?, 'off_1', 'Paid Registrant', '+919600000023',
        2500000, 'INR', 'PAID', 'RAZORPAY', 'pay_pos_001', 0
      )
    `).run(bizId, orgId);

    const positiveDbReport = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });
    expect(positiveDbReport.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 1,
      verifiedCollectedCashINR: 0,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });

    const mixedSnapshotReport = evaluateAdmissionsSnapshot({
      business: {
        businessId: bizId,
        organizationId: orgId,
        name: 'Summit Academy',
        publicSlug: 'summit-academy',
        verticalId: 'coaching',
        verticalName: 'Coaching'
      },
      now: NOW_ISO,
      leads: [],
      conversations: [],
      paymentRequests: [],
      manualUpiClaims: [],
      callbacks: [],
      revenueRecords: [],
      paidOrders: [
        { id: 'uord_paid_free_zero', amountMinor: 0, status: 'PAID', paymentProvider: 'FREE', isTest: 0 },
        { id: 'uord_paid_positive_only', amountMinor: 2500000, status: 'PAID', paymentProvider: 'RAZORPAY', providerPaymentId: 'pay_pos_001', isTest: 0 }
      ]
    });
    expect(mixedSnapshotReport.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 1,
      verifiedCollectedCashINR: 0,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });
  });

  it('18. owner-confirmed ₹15,000 manual UPI claim for non-platform client writes CLIENT_REVENUE, counts ₹15,000 once, and stays idempotent on duplicate confirmation & PAID order', async () => {
    const db = getDb();
    const razorpay = new RazorpayAdapter();
    const utr = '412345678915';

    db.prepare(`
      INSERT INTO manual_upi_claims (
        id, organization_id, business_id, payer_name, payer_phone, utr,
        amount_inr, service_rendered, status, claimed_at, is_test
      ) VALUES (
        'upi_client_15k', ?, ?, 'Ananya Rao', '+919700000015', ?,
        15000, 'JEE Foundation Batch Fee', 'PAYMENT_CLAIMED', '2026-12-07 09:00:00', 0
      )
    `).run(orgId, bizId, utr);

    // Linked universal order awaiting UTR verification
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, payment_provider, provider_payment_id, is_test
      ) VALUES (
        'uord_upi_client_15k', ?, ?, 'off_1', 'Ananya Rao', '+919700000015',
        1500000, 'INR', 'PAYMENT_CLAIMED', 'MANUAL_UPI', ?, 0
      )
    `).run(bizId, orgId, utr);

    const beforeConfirm = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });
    expect(beforeConfirm.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 0,
      verifiedCollectedCashINR: 0,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });
    expect(beforeConfirm.counts.upiClaimsAwaitingVerification).toBe(1);

    await razorpay.confirmManualUpiClaim({
      claimId: 'upi_client_15k',
      utr,
      businessId: bizId,
      organizationId: orgId,
      amountINR: 15000,
      ownerUserId: OwnerAuthService.OWNER_USER_ID
    });

    const revRowsAfterFirst = db.prepare(`SELECT * FROM revenue_records WHERE transaction_id = ?`).all(utr) as any[];
    expect(revRowsAfterFirst).toHaveLength(1);
    expect(revRowsAfterFirst[0].revenue_type).toBe('CLIENT_REVENUE');
    expect(revRowsAfterFirst[0].organization_id).toBe(orgId);
    expect(revRowsAfterFirst[0].business_id).toBe(bizId);
    expect(revRowsAfterFirst[0].amount_inr).toBe(15000);
    expect(revRowsAfterFirst[0].verified).toBe(1);

    const afterFirstConfirm = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });
    // Both revenue_records (CLIENT_REVENUE) and universal_orders (PAID via provider_payment_id=utr) exist -> no double-counting
    expect(afterFirstConfirm.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 1,
      verifiedCollectedCashINR: 15000,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });
    expect(afterFirstConfirm.counts.upiClaimsAwaitingVerification).toBe(0);

    // Duplicate confirmation / retried UTR call must remain strictly idempotent (stays ₹15,000, not ₹30,000)
    await razorpay.confirmManualUpiClaim({
      claimId: 'upi_client_15k',
      utr,
      businessId: bizId,
      organizationId: orgId,
      amountINR: 15000,
      ownerUserId: OwnerAuthService.OWNER_USER_ID
    });
    await razorpay.confirmManualUpiClaim({
      utr,
      businessId: bizId,
      organizationId: orgId,
      amountINR: 15000,
      ownerUserId: OwnerAuthService.OWNER_USER_ID
    });

    const revRowsAfterRetries = db.prepare(`SELECT * FROM revenue_records WHERE transaction_id = ?`).all(utr) as any[];
    expect(revRowsAfterRetries).toHaveLength(1);

    const afterRetriesReport = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });
    expect(afterRetriesReport.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 1,
      verifiedCollectedCashINR: 15000,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });
  });

  it('19. full financial-baseline check: counts Razorpay + owner-confirmed client UPI while excluding unconfirmed PAYMENT_CLAIMED, zero-value PAID, and TEST/SIMULATED rows', async () => {
    const db = getDb();
    const razorpay = new RazorpayAdapter();
    const confirmedUtr = '512345678915';

    // 1. Razorpay-confirmed payment (₹25,000) + matching PAID universal_orders
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, payment_provider, provider_payment_id, is_test
      ) VALUES (
        'uord_rzp_full_1', ?, ?, 'off_1', 'Rohan Mehta', '+919700000101',
        2500000, 'INR', 'PAID', 'RAZORPAY', 'pay_rzp_full_01', 0
      )
    `).run(bizId, orgId);
    db.prepare(`
      INSERT INTO revenue_records (
        id, organization_id, business_id, revenue_type, source, transaction_id,
        amount_inr, amount_minor, currency, verified, verification_method, classification
      ) VALUES (
        'rev_rzp_full_1', ?, ?, 'CLIENT_REVENUE', 'RAZORPAY', 'pay_rzp_full_01',
        25000, 2500000, 'INR', 1, 'RAZORPAY_WEBHOOK', 'REAL'
      )
    `).run(orgId, bizId);

    // 2. Owner-confirmed manual UPI claim (₹15,000)
    db.prepare(`
      INSERT INTO manual_upi_claims (
        id, organization_id, business_id, payer_name, payer_phone, utr,
        amount_inr, service_rendered, status, claimed_at, is_test
      ) VALUES (
        'upi_confirmed_full', ?, ?, 'Sneha Iyer', '+919700000102', ?,
        15000, 'NEET Dropper Batch', 'PAYMENT_CLAIMED', '2026-12-07 08:30:00', 0
      )
    `).run(orgId, bizId, confirmedUtr);
    await razorpay.confirmManualUpiClaim({
      claimId: 'upi_confirmed_full',
      utr: confirmedUtr,
      businessId: bizId,
      organizationId: orgId,
      amountINR: 15000,
      ownerUserId: OwnerAuthService.OWNER_USER_ID
    });

    // 3. Unconfirmed PAYMENT_CLAIMED manual UPI claim (₹18,000) -> MUST be ₹0 cash & 0 paid admissions
    db.prepare(`
      INSERT INTO manual_upi_claims (
        id, organization_id, business_id, payer_name, payer_phone, utr,
        amount_inr, service_rendered, status, claimed_at, is_test
      ) VALUES (
        'upi_unconfirmed_full', ?, ?, 'Kabir Sethi', '+919700000103', '612345678918',
        18000, 'NEET Crash Course', 'PAYMENT_CLAIMED', '2026-12-07 09:15:00', 0
      )
    `).run(orgId, bizId);

    // 4. Zero-value PAID registration -> MUST NOT increment paid admissions count
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, payment_provider, provider_payment_id, is_test
      ) VALUES (
        'uord_free_full_0', ?, ?, 'off_1', 'Free Webinar Lead', '+919700000104',
        0, 'INR', 'PAID', 'FREE', 'free_full_0', 0
      )
    `).run(bizId, orgId);

    // 5. TEST and SIMULATED payments -> MUST remain 0 cash / 0 admissions
    db.prepare(`
      INSERT INTO universal_orders (
        id, business_id, organization_id, offer_id, customer_name, customer_phone,
        amount_minor, currency, status, payment_provider, provider_payment_id, is_test
      ) VALUES (
        'uord_test_full_1', ?, ?, 'off_1', 'Test Student', '+919700000105',
        5000000, 'INR', 'PAID', 'RAZORPAY', 'pay_test_full_1', 1
      )
    `).run(bizId, orgId);
    db.prepare(`
      INSERT INTO revenue_records (
        id, organization_id, business_id, revenue_type, source, transaction_id,
        amount_inr, currency, verified, verification_method, classification
      ) VALUES
      ('rev_test_full', ?, ?, 'CLIENT_REVENUE', 'RAZORPAY', 'tx_test_full', 50000, 'INR', 1, 'RAZORPAY_WEBHOOK', 'TEST'),
      ('rev_sim_full', ?, ?, 'CLIENT_REVENUE', 'RAZORPAY', 'tx_sim_full', 60000, 'INR', 1, 'RAZORPAY_WEBHOOK', 'SIMULATED')
    `).run(orgId, bizId, orgId, bizId);

    const report = await AdmissionsShadowEvaluator.evaluate({
      organizationId: orgId,
      businessId: bizId,
      now: NOW_ISO
    });

    expect(report.verifiedBaseline).toEqual({
      verifiedPaidAdmissionsCount: 2,
      verifiedCollectedCashINR: 40000,
      basis: 'AUTHORITATIVE_VERIFIED_REVENUE_RECORDS'
    });
    expect(report.counts.upiClaimsAwaitingVerification).toBe(1);
    expect(report.declaredFeeExposureINR).toBe(18000);
  });
});
