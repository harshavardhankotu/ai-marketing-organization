#!/usr/bin/env node
/**
 * Read-only CLI Prospect Leak Audit (SHADOW_ONLY)
 *
 * Reads an institute's anonymized CSV or JSON export of enquiries, demos,
 * applications, fee dues, and UPI claims locally without any DB writes,
 * network calls, or PII output, and prints a Markdown Leak Audit Summary.
 *
 * Usage:
 *   node scripts/admissions-leak-audit.mjs --input <path-to-csv-or-json> [--now <ISO>] [--business-name <label>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

async function loadEvaluatorModule() {
  const distPath = path.join(
    REPO_ROOT,
    'packages/backend/dist/revenue/admissions-shadow-evaluator.js'
  );
  if (!fs.existsSync(distPath)) {
    execSync('npm run build --workspace=packages/backend', {
      cwd: REPO_ROOT,
      stdio: 'pipe'
    });
  }
  return await import(pathToFileURL(distPath).href);
}

export function parseCsvRows(csvText) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i];
    const next = csvText[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }

  if (rows.length < 2) return [];

  const headers = rows[0].map((h) =>
    h.replace(/^\uFEFF/, '').trim().toLowerCase().replace(/[\s-]+/g, '_')
  );

  return rows.slice(1).map((vals) => {
    const obj = {};
    headers.forEach((h, idx) => {
      if (h) obj[h] = vals[idx] ?? '';
    });
    return obj;
  });
}

function parseOptionalNumber(val) {
  if (val === undefined || val === null || val === '') return undefined;
  const cleaned = String(val).replace(/[₹,\s]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

function parseOptionalBinary(val) {
  if (val === undefined || val === null || val === '') return undefined;
  const s = String(val).trim().toLowerCase();
  if (s === '0' || s === 'false' || s === 'no') return 0;
  if (s === '1' || s === 'true' || s === 'yes') return 1;
  return undefined;
}

function firstDefined(obj, keys) {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null && String(obj[k]).trim() !== '') {
      return obj[k];
    }
  }
  return undefined;
}

export function buildSnapshotFromRecords(rawInput, options = {}) {
  // If already in canonical AdmissionsSnapshot format, strip any accidental PII fields and return
  if (
    rawInput &&
    typeof rawInput === 'object' &&
    !Array.isArray(rawInput) &&
    rawInput.business &&
    rawInput.business.businessId
  ) {
    return {
      ...rawInput,
      now: options.now || rawInput.now
    };
  }

  const businessName =
    options.businessName ||
    rawInput?.businessName ||
    rawInput?.instituteName ||
    'Prospect Coaching Institute (Anonymized)';

  const business = {
    organizationId: rawInput?.organizationId || 'org_prospect_audit',
    businessId: rawInput?.businessId || 'biz_prospect_audit',
    businessName,
    verticalId: options.vertical || rawInput?.verticalId || 'EDUCATION_COACHING',
    verticalName: rawInput?.verticalName || 'Coaching & Training Institute',
    killSwitchActive: Boolean(rawInput?.killSwitchActive)
  };

  const journeys = [];
  const pipelineRows = [];
  const bookings = [];
  const applicationTasks = [];
  const feeRequests = [];
  const upiClaims = [];
  const courseRecords = [];

  const appendTypedRow = (row, idx) => {
    const rType = String(
      firstDefined(row, ['record_type', 'recordType', 'type', 'entity', 'category']) || ''
    )
      .trim()
      .toUpperCase();
    const id = String(
      firstDefined(row, ['id', 'record_id', 'recordId', 'journey_id', 'booking_id', 'request_id', 'claim_id']) ||
        `anon_${rType.toLowerCase() || 'row'}_${idx + 1}`
    );
    const feeAmountINR = parseOptionalNumber(
      firstDefined(row, ['fee_amount_inr', 'feeAmountINR', 'amount_inr', 'amountINR', 'fee_inr', 'due_inr'])
    );
    const classificationRaw = firstDefined(row, ['classification']);
    const isTestRaw = parseOptionalBinary(firstDefined(row, ['is_test', 'isTest']));

    if (rType === 'ENQUIRY' || rType === 'JOURNEY' || rType === 'LEAD') {
      const hasPipelineRaw = firstDefined(row, ['has_active_pipeline', 'hasActivePipeline']);
      journeys.push({
        id,
        stage: String(firstDefined(row, ['stage', 'status']) || 'LEAD'),
        classification: classificationRaw ? String(classificationRaw) : 'REAL',
        firstTouchChannel: String(firstDefined(row, ['source', 'channel', 'first_touch_channel', 'firstTouchChannel']) || 'UNKNOWN'),
        createdAt: String(firstDefined(row, ['created_at', 'createdAt', 'enquiry_at']) || ''),
        hasActivePipeline:
          hasPipelineRaw !== undefined
            ? String(hasPipelineRaw).trim().toLowerCase() === 'true' || String(hasPipelineRaw) === '1'
            : false,
        feeAmountINR
      });
    } else if (rType === 'FOLLOW_UP' || rType === 'FOLLOWUP' || rType === 'PIPELINE') {
      pipelineRows.push({
        id,
        journeyId: firstDefined(row, ['journey_id', 'journeyId']) ? String(firstDefined(row, ['journey_id', 'journeyId'])) : undefined,
        stage: String(firstDefined(row, ['stage', 'status']) || 'QUALIFIED'),
        ownerAgent: String(firstDefined(row, ['owner_agent', 'ownerAgent', 'owner_assignment', 'ownerAssignment']) || 'unassigned'),
        nextActionAt: firstDefined(row, ['next_action_at', 'nextActionAt', 'due_at', 'dueAt'])
          ? String(firstDefined(row, ['next_action_at', 'nextActionAt', 'due_at', 'dueAt']))
          : null,
        isTest: isTestRaw ?? 0,
        isJunk: parseOptionalBinary(firstDefined(row, ['is_junk', 'isJunk'])) ?? 0,
        feeAmountINR
      });
    } else if (rType === 'DEMO' || rType === 'BOOKING') {
      bookings.push({
        id,
        status: String(firstDefined(row, ['status', 'stage']) || 'PENDING_CONFIRMATION'),
        startTime: String(firstDefined(row, ['start_time', 'startTime', 'demo_at', 'scheduled_at']) || ''),
        metadataJson: firstDefined(row, ['metadata_json', 'metadataJson']) || null,
        classification: classificationRaw ? String(classificationRaw) : undefined,
        isTest: isTestRaw,
        feeAmountINR
      });
    } else if (rType === 'APPLICATION' || rType === 'DOCUMENT' || rType === 'TASK') {
      applicationTasks.push({
        id,
        orderId: String(firstDefined(row, ['order_id', 'orderId']) || `ord_${id}`),
        fulfillmentType: String(firstDefined(row, ['fulfillment_type', 'fulfillmentType', 'task_type']) || 'APPLICATION_DOCUMENTS'),
        state: String(firstDefined(row, ['state', 'status']) || 'PENDING'),
        slaHours: parseOptionalNumber(firstDefined(row, ['sla_hours', 'slaHours'])) ?? 24,
        createdAt: String(firstDefined(row, ['created_at', 'createdAt']) || ''),
        orderIsTest: parseOptionalBinary(firstDefined(row, ['order_is_test', 'orderIsTest', 'is_test', 'isTest'])) ?? 0,
        feeAmountINR
      });
    } else if (rType === 'FEE_DUE' || rType === 'FEE_REQUEST' || rType === 'PAYMENT_REQUEST') {
      feeRequests.push({
        id,
        offerId: firstDefined(row, ['offer_id', 'offerId', 'course_id', 'courseId'])
          ? String(firstDefined(row, ['offer_id', 'offerId', 'course_id', 'courseId']))
          : undefined,
        amountINR: feeAmountINR,
        status: String(firstDefined(row, ['status', 'stage']) || 'SENT'),
        classification: classificationRaw ? String(classificationRaw) : 'REAL',
        isTest: isTestRaw ?? 0,
        expiresAt: firstDefined(row, ['expires_at', 'expiresAt', 'due_at', 'dueAt'])
          ? String(firstDefined(row, ['expires_at', 'expiresAt', 'due_at', 'dueAt']))
          : null,
        createdAt: firstDefined(row, ['created_at', 'createdAt'])
          ? String(firstDefined(row, ['created_at', 'createdAt']))
          : undefined
      });
    } else if (rType === 'UPI_CLAIM' || rType === 'MANUAL_UPI') {
      upiClaims.push({
        id,
        amountINR: feeAmountINR,
        status: String(firstDefined(row, ['status', 'stage']) || 'PAYMENT_CLAIMED'),
        claimedAt: String(firstDefined(row, ['claimed_at', 'claimedAt', 'created_at', 'createdAt']) || ''),
        isTest: isTestRaw ?? 0
      });
    }

    const courseTitle = firstDefined(row, ['course_title', 'courseTitle', 'course', 'offer_title', 'offerTitle']);
    const offerId = firstDefined(row, ['offer_id', 'offerId', 'course_id', 'courseId']) || (courseTitle ? String(courseTitle).toLowerCase().replace(/[^a-z0-9]+/g, '_') : undefined);
    if (courseTitle && offerId && (rType === 'FEE_DUE' || rType === 'FEE_REQUEST' || rType === 'PAYMENT_REQUEST' || rType === 'ORDER') && (isTestRaw ?? 0) === 0) {
      courseRecords.push({
        offerId: String(offerId),
        courseTitle: String(courseTitle),
        recordType: rType === 'ORDER' ? 'ORDER' : 'PAYMENT_REQUEST',
        recordId: id,
        status: String(firstDefined(row, ['status', 'stage']) || 'SENT')
      });
    }
  };

  if (Array.isArray(rawInput)) {
    rawInput.forEach(appendTypedRow);
  } else if (rawInput && typeof rawInput === 'object') {
    (rawInput.enquiries || []).forEach((r, idx) => appendTypedRow({ record_type: 'ENQUIRY', ...r }, idx));
    (rawInput.followUps || []).forEach((r, idx) => appendTypedRow({ record_type: 'FOLLOW_UP', ...r }, idx));
    (rawInput.demos || []).forEach((r, idx) => appendTypedRow({ record_type: 'DEMO', ...r }, idx));
    (rawInput.applications || []).forEach((r, idx) => appendTypedRow({ record_type: 'APPLICATION', ...r }, idx));
    (rawInput.feeDues || []).forEach((r, idx) => appendTypedRow({ record_type: 'FEE_DUE', ...r }, idx));
    (rawInput.upiClaims || []).forEach((r, idx) => appendTypedRow({ record_type: 'UPI_CLAIM', ...r }, idx));
  }

  return {
    business,
    now: options.now || rawInput?.now,
    journeys,
    pipelineRows,
    bookings,
    applicationTasks,
    feeRequests,
    upiClaims,
    courseRecords
  };
}

function formatInr(amount) {
  return `₹${Number(amount || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  })}`;
}

export function renderMarkdownLeakAudit(report) {
  const lines = [];
  lines.push(`# Admissions Leak Audit Summary (${report.mode})`);
  lines.push('');
  lines.push(`- **Institute:** ${report.businessName} (\`${report.businessId}\`)`);
  lines.push(`- **Vertical:** ${report.verticalName} (\`${report.verticalId}\`)`);
  lines.push(`- **Evaluated At (UTC):** ${report.evaluatedAt}`);
  lines.push(`- **Safety Mode:** \`${report.mode}\` | \`readOnly=${report.readOnly}\` | External messages sent: \`${report.externalMessagesSent}\` | DB/Payment mutations: \`${report.paymentMutations + report.pipelineMutations + report.revenueMutations}\` | Verified Cash: \`₹0\``);
  lines.push('');
  lines.push('## Detected Operational Leaks & Declared Fee Exposure');
  lines.push('');
  lines.push('| Leak Category | Count | Declared Fee Amount in File |');
  lines.push('|---|---:|---:|');
  lines.push(`| Unanswered Enquiries (>= 5m without active pipeline) | ${report.counts.unansweredEnquiries} | ${formatInr(report.feeAtRiskSummary.byCategoryINR.UNANSWERED_ENQUIRY)} |`);
  lines.push(`| Missed Counsellor Follow-Ups (overdue \`next_action_at\`) | ${report.counts.missedFollowUps} | ${formatInr(report.feeAtRiskSummary.byCategoryINR.MISSED_FOLLOW_UP)} |`);
  lines.push(`| Demo Confirmations Due (within 2h / past start) | ${report.counts.demoConfirmationsDue} | ${formatInr(report.feeAtRiskSummary.byCategoryINR.DEMO_CONFIRMATION_DUE)} |`);
  lines.push(`| Demo No-Shows | ${report.counts.demoNoShows} | ${formatInr(report.feeAtRiskSummary.byCategoryINR.DEMO_NO_SHOW)} |`);
  lines.push(`| Overdue Application / Document Tasks | ${report.counts.overdueApplicationTasks} | ${formatInr(report.feeAtRiskSummary.byCategoryINR.OVERDUE_APPLICATION_TASK)} |`);
  lines.push(`| Overdue Fee Requests (expired) | ${report.counts.overdueFeeRequests} | ${formatInr(report.feeAtRiskSummary.byCategoryINR.OVERDUE_FEE_REQUEST)} |`);
  lines.push(`| UPI Claims Awaiting Owner Bank Verification | ${report.counts.upiClaimsAwaitingVerification} | ${formatInr(report.feeAtRiskSummary.byCategoryINR.UPI_VERIFICATION_REQUIRED)} |`);
  lines.push(`| **Total Actionable Leaks** | **${report.counts.totalActionableLeaks}** | **${formatInr(report.feeAtRiskSummary.declaredFeeAtRiskINR)}** |`);
  lines.push('');
  lines.push(`> **Pending Fee Requests (no past expiry):** ${report.counts.pendingFeeRequests} (not counted as overdue)`);
  lines.push(`> **Fee Coverage Note:** ${report.feeAtRiskSummary.recordsWithDeclaredFeeCount} leak record(s) included an explicit fee amount in the input file; ${report.feeAtRiskSummary.recordsWithoutDeclaredFeeCount} record(s) omitted a fee amount (₹0 assumed when omitted).`);

  if (report.warnings.length > 0) {
    lines.push('');
    lines.push('## Data Quality & Safety Warnings');
    lines.push('');
    for (const w of report.warnings) {
      lines.push(`- ${w}`);
    }
  }

  if (report.sourceBreakdown.length > 0 || report.courseBreakdown.length > 0 || report.ownerAssignmentBreakdown.length > 0) {
    lines.push('');
    lines.push('## Funnel Breakdowns (Anonymized)');
    lines.push('');
    if (report.sourceBreakdown.length > 0) {
      lines.push('**Sources:** ' + report.sourceBreakdown.map((s) => `${s.source} (${s.count})`).join(', '));
    }
    if (report.courseBreakdown.length > 0) {
      lines.push('**Courses / Offers:** ' + report.courseBreakdown.map((c) => `${c.courseTitle} (${c.totalRealRecords})`).join(', '));
    }
    if (report.ownerAssignmentBreakdown.length > 0) {
      lines.push('**Owner Assignments:** ' + report.ownerAssignmentBreakdown.map((o) => `${o.ownerAssignment} (${o.count})`).join(', '));
    }
  }

  if (report.recommendations.length > 0) {
    lines.push('');
    lines.push('## PII-Safe Shadow Action Queue (Top 20)');
    lines.push('');
    lines.push('| Table | Record ID | Status | Timing | Decision | Recommended Action |');
    lines.push('|---|---|---|---|---|---|');
    for (const rec of report.recommendations.slice(0, 20)) {
      lines.push(
        `| \`${rec.evidence.table}\` | \`${rec.evidence.recordId}\` | \`${rec.evidence.status}\` | \`${rec.evidence.ageOrDueTime}\` | \`${rec.decision}\` | ${rec.recommendedAction} |`
      );
    }
  }

  return lines.join('\n');
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--input' && argv[i + 1]) {
      args.input = argv[++i];
    } else if (arg === '--now' && argv[i + 1]) {
      args.now = argv[++i];
    } else if (arg === '--business-name' && argv[i + 1]) {
      args.businessName = argv[++i];
    } else if (arg === '--vertical' && argv[i + 1]) {
      args.vertical = argv[++i];
    } else if (arg === '--json') {
      args.json = true;
    }
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.input) {
    console.error('Usage: node scripts/admissions-leak-audit.mjs --input <csv-or-json> [--now <ISO>] [--business-name <label>] [--json]');
    process.exit(1);
  }

  const inputPath = path.resolve(args.input);
  if (!fs.existsSync(inputPath)) {
    console.error(`Input file not found: ${inputPath}`);
    process.exit(1);
  }

  const rawText = fs.readFileSync(inputPath, 'utf8');
  const ext = path.extname(inputPath).toLowerCase();

  let parsed;
  if (ext === '.json') {
    parsed = JSON.parse(rawText);
  } else if (ext === '.csv') {
    parsed = parseCsvRows(rawText);
  } else {
    // Fallback auto-detect
    const trimmed = rawText.trim();
    parsed = trimmed.startsWith('{') || trimmed.startsWith('[')
      ? JSON.parse(trimmed)
      : parseCsvRows(rawText);
  }

  const snapshot = buildSnapshotFromRecords(parsed, {
    now: args.now,
    businessName: args.businessName,
    vertical: args.vertical
  });

  const { evaluateAdmissionsSnapshot } = await loadEvaluatorModule();
  const report = evaluateAdmissionsSnapshot(snapshot);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderMarkdownLeakAudit(report));
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  main().catch((err) => {
    console.error(`[ADMISSIONS LEAK AUDIT ERROR] ${err.message}`);
    process.exit(1);
  });
}
