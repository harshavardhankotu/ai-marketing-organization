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
});
