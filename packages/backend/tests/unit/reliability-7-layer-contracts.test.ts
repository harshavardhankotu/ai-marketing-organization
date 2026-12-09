import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertRevenueRecognitionInvariant,
  computeRecognizedCashINR,
  evaluateSocialDealEligibility,
  OutboxTransitionError,
  parseNonEmptyVpa,
  parsePositiveInrAmount,
  parseUtcIsoTimestamp,
  parseVerifiedDeliveryId,
  RevenueInvariantError,
  validateOutboxTransition,
  type OutboxLifecycleState,
  type PaymentRecognitionRecord
} from '@ai-marketing/shared';
import { SecureFetchError, SecureUrlFetcher, SiteAuditScanner } from '@ai-marketing/sitefix-core';
import { MultiChannelOutbox } from '../../src/commerce/multi-channel-outbox.js';
import { resetDbForTesting } from '../../src/db/client.js';
import { renderSiteAuditPage } from '../../src/tools/site-audit/site-audit-page.js';
import { OWNER_TOOL_SLUGS, renderOwnerToolPage } from '../../src/tools/site-audit/owner-tool-pages.js';
import {
  sanitizeAttributionToken,
  sanitizeIdentityId
} from '../../src/tools/site-audit/sitefix-funnel-attribution.js';
// @ts-ignore JS ESM guardrail script
import { checkWorkspaceImportBoundaries } from '../../../../scripts/lint-repo-invariants.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

/**
 * Deterministic zero-dependency seeded PRNG (Mulberry32) for reproducible property/fuzz tests.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

describe('7-Layer Engineering Reliability Contracts & Seeded Property Suites', () => {
  // ==========================================================================
  // 1. Layer 1 & 4: Outbox State-Machine Contracts + Injectable Clock
  // ==========================================================================
  describe('Outbox State-Machine Invariants & Deterministic Clock', () => {
    beforeEach(() => {
      resetDbForTesting();
      MultiChannelOutbox.resetInstance();
    });

    afterEach(() => {
      MultiChannelOutbox.getInstance().setClockForTesting(null);
      MultiChannelOutbox.resetInstance();
    });

    it('treats SENT and DEAD_LETTER as strictly terminal states (all outgoing transitions throw)', () => {
      const allStates: OutboxLifecycleState[] = [
        'PENDING',
        'RESERVED',
        'SENT',
        'FAILED_RETRYABLE',
        'DEAD_LETTER'
      ];

      for (const terminal of ['SENT', 'DEAD_LETTER'] as const) {
        for (const target of allStates) {
          expect(() =>
            validateOutboxTransition({
              fromState: terminal,
              toState: target,
              operationType: 'channel_deal_card',
              deliveryId: '12345',
              lastError: 'some error'
            })
          ).toThrowError(OutboxTransitionError);
        }
      }
    });

    it('blocks channel_deal_card -> SENT without a verified deliveryId and enforces reason invariants', () => {
      for (const badId of ['', '   ', '0', '-1', '-999', 'null', 'undefined', 'NaN', 'false', 'none', null, undefined]) {
        let caught: unknown;
        try {
          validateOutboxTransition({
            fromState: 'RESERVED',
            toState: 'SENT',
            operationType: 'channel_deal_card',
            deliveryId: badId as any
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(OutboxTransitionError);
        expect((caught as OutboxTransitionError).code).toBe('UNVERIFIED_DELIVERY_ID');
      }

      expect(() =>
        validateOutboxTransition({
          fromState: 'RESERVED',
          toState: 'DEAD_LETTER',
          lastError: '   '
        })
      ).toThrowError(/DEAD_LETTER_REASON_REQUIRED/);

      expect(() =>
        validateOutboxTransition({
          fromState: 'RESERVED',
          toState: 'FAILED_RETRYABLE',
          lastError: ''
        })
      ).toThrowError(/RETRY_ERROR_REASON_REQUIRED/);

      // Backwards-compatible 429 retry scheduling: FAILED_RETRYABLE -> FAILED_RETRYABLE with nextRetryAt
      const retryPatch = validateOutboxTransition({
        fromState: 'FAILED_RETRYABLE',
        toState: 'FAILED_RETRYABLE',
        lastError: 'HTTP_429_RATE_LIMITED',
        nextRetryAt: '2026-04-01T12:05:00.000Z'
      });
      expect(retryPatch).toEqual({
        state: 'FAILED_RETRYABLE',
        lastError: 'HTTP_429_RATE_LIMITED',
        nextRetryAt: '2026-04-01T12:05:00.000Z'
      });
    });

    it('enforces terminal states and deterministic stale-lease recovery on live MultiChannelOutbox', async () => {
      let currentMs = Date.parse('2026-04-10T10:00:00.000Z');
      const outbox = new MultiChannelOutbox({ nowFn: () => currentMs });

      const sentEntry = await outbox.enqueue({
        dealId: 'deal_contract_1',
        contentId: 'content_contract_1',
        channel: 'telegram',
        clickId: 'clk_contract_1',
        operationType: 'channel_deal_card',
        utcDate: '2026-04-10'
      });
      expect(await outbox.reserve(sentEntry.id)).toBe(true);
      await outbox.transition(sentEntry.id, 'SENT', { deliveryId: '987654' });

      // Attempting to reopen SENT fails closed
      await expect(
        outbox.transition(sentEntry.id, 'FAILED_RETRYABLE', { lastError: 'late_error' })
      ).rejects.toThrowError(OutboxTransitionError);

      // DEAD_LETTER compliance item cannot be promoted to SENT
      const blockedEntry = await outbox.enqueue({
        dealId: 'deal_contract_2',
        contentId: 'content_contract_2',
        channel: 'telegram',
        clickId: 'clk_contract_2',
        operationType: 'channel_deal_card',
        utcDate: '2026-04-10'
      });
      expect(await outbox.reserve(blockedEntry.id)).toBe(true);
      await outbox.transition(blockedEntry.id, 'DEAD_LETTER', {
        lastError: 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS'
      });
      await expect(
        outbox.transition(blockedEntry.id, 'SENT', { deliveryId: '111222' })
      ).rejects.toThrowError(OutboxTransitionError);

      // Deterministic injected clock recovers stale RESERVED leases cleanly
      const staleEntry = await outbox.enqueue({
        dealId: 'deal_contract_3',
        contentId: 'content_contract_3',
        channel: 'telegram',
        clickId: 'clk_contract_3',
        operationType: 'channel_deal_card',
        utcDate: '2026-04-10'
      });
      expect(await outbox.reserve(staleEntry.id)).toBe(true);

      // Advance clock only 5 minutes (< 10 min threshold) -> 0 recovered
      currentMs += 5 * 60 * 1000;
      expect(await outbox.recoverStaleReserved(10 * 60 * 1000)).toBe(0);

      // Advance clock another 6 minutes (total 11 min > 10 min threshold) -> 1 recovered
      currentMs += 6 * 60 * 1000;
      expect(await outbox.recoverStaleReserved(10 * 60 * 1000)).toBe(1);
    });
  });

  // ==========================================================================
  // 2. Layer 1 & 4: Revenue Recognition & Refinement Type Contracts
  // ==========================================================================
  describe('Revenue Recognition Invariants & Refinement Parsers', () => {
    it('guarantees TEST_SANDBOX and PAYMENT_CLAIMED contribute strictly ₹0 to cashReceivedINR', () => {
      const unverifiedRecords: PaymentRecognitionRecord[] = [
        { kind: 'TEST_SANDBOX', orderId: 'order_test_1', amountINR: 499 },
        { kind: 'PAYMENT_CLAIMED', claimId: 'claim_1', utr: '123456789012', amountINR: 499 }
      ];

      expect(() => assertRevenueRecognitionInvariant(unverifiedRecords, 0)).not.toThrow();
      expect(() => assertRevenueRecognitionInvariant(unverifiedRecords, 499)).toThrowError(RevenueInvariantError);
      expect(() => assertRevenueRecognitionInvariant(unverifiedRecords, 998)).toThrowError(RevenueInvariantError);

      const mixedRecords: PaymentRecognitionRecord[] = [
        ...unverifiedRecords,
        { kind: 'LIVE_CAPTURED', orderId: 'order_live_1', providerPaymentId: 'pay_Live001', amountINR: 499 },
        { kind: 'BANK_VERIFIED', claimId: 'claim_2', bankReference: 'UTR998877665544', amountINR: 499 }
      ];
      expect(() => assertRevenueRecognitionInvariant(mixedRecords, 998)).not.toThrow();
      expect(() => assertRevenueRecognitionInvariant(mixedRecords, 1497)).toThrowError(RevenueInvariantError);
    });

    it('rejects LIVE_CAPTURED / BANK_VERIFIED records with missing evidence or invalid amounts', () => {
      expect(() =>
        computeRecognizedCashINR({
          kind: 'LIVE_CAPTURED',
          orderId: 'order_bad',
          providerPaymentId: '',
          amountINR: 499
        })
      ).toThrowError(/INVALID_LIVE_CAPTURE_EVIDENCE/);

      expect(() =>
        computeRecognizedCashINR({
          kind: 'BANK_VERIFIED',
          claimId: 'claim_bad',
          bankReference: '0',
          amountINR: 499
        })
      ).toThrowError(/INVALID_BANK_VERIFICATION_EVIDENCE/);

      expect(() =>
        computeRecognizedCashINR({
          kind: 'LIVE_CAPTURED',
          orderId: 'order_zero',
          providerPaymentId: 'pay_123',
          amountINR: 0
        })
      ).toThrowError(/INVALID_LIVE_CAPTURE_EVIDENCE/);
    });

    it('fuzzes refinement parsers across valid and adversarial values', () => {
      expect(parsePositiveInrAmount(499)).toBe(499);
      expect(parsePositiveInrAmount('1499.5')).toBe(1499.5);
      for (const bad of [0, -1, -0.01, NaN, Infinity, -Infinity, '', 'abc', null, undefined, {}]) {
        expect(parsePositiveInrAmount(bad)).toBeNull();
      }

      expect(parseUtcIsoTimestamp('2026-04-10T12:30:00.000Z')).toBe('2026-04-10T12:30:00.000Z');
      for (const bad of ['', '2026-04-10', 'not-a-date', '2026-99-99T00:00:00Z', null, 12345]) {
        expect(parseUtcIsoTimestamp(bad)).toBeNull();
      }

      expect(parseVerifiedDeliveryId('tg_msg_999')).toBe('tg_msg_999');
      expect(parseVerifiedDeliveryId(1042)).toBe('1042');
      for (const bad of ['', ' ', '0', '-42', 'null', 'NaN', 'undefined', 'false', 'none', 'x'.repeat(257)]) {
        expect(parseVerifiedDeliveryId(bad)).toBeNull();
      }

      expect(parseNonEmptyVpa('merchant.store@okaxis')).toBe('merchant.store@okaxis');
      for (const bad of ['', 'no-at-sign', '@bank', 'user@', 'a@b', 'user name@upi', 'u@b/path']) {
        expect(parseNonEmptyVpa(bad)).toBeNull();
      }
    });
  });

  // ==========================================================================
  // 3. Layer 3: Deterministic Seeded Property & Fuzz Tests
  // ==========================================================================
  describe('Seeded Property / Fuzz Tests (Scanner, SSRF, Compliance, Attribution)', () => {
    it('robots.txt property test (100 random docs): exact equivalence with uncommented Disallow: /', async () => {
      const rng = mulberry32(20260410);
      const scopedPaths = [
        '/api/v1/auth/',
        '/admin',
        '/checkout/',
        '/private/',
        '/wp-admin/',
        '/search?q=',
        '/tmp/'
      ];

      for (let i = 0; i < 100; i++) {
        const shouldDisallowAll = rng() < 0.35;
        const lines: string[] = ['User-agent: *'];
        const lineCount = randInt(rng, 2, 10);

        for (let j = 0; j < lineCount; j++) {
          const r = rng();
          if (r < 0.35) {
            lines.push(`Disallow: ${pick(rng, scopedPaths)}`);
          } else if (r < 0.55) {
            // Commented-out Disallow: / MUST NOT trigger disallowsAll!
            lines.push(`# Disallow: /`);
          } else if (r < 0.75) {
            lines.push(`Allow: /`);
          } else {
            lines.push(`Sitemap: https://example-shop-${i}.com/sitemap.xml`);
          }
        }

        if (shouldDisallowAll) {
          const variant = pick(rng, ['Disallow: /', 'disallow: /', 'Disallow:   /  # block all', 'Disallow: /   ']);
          lines.splice(randInt(rng, 1, lines.length), 0, variant);
        }

        const robotsBody = lines.join('\n');
        const htmlBody = `<!doctype html><html><head><title>Shop ${i}</title><meta name="description" content="Valid description for shop ${i} testing."></head><body><h1>Shop ${i}</h1></body></html>`;

        const scanner = new SiteAuditScanner({
          skipDnsForInjectedFetch: true,
          fetchImpl: (async (input: any) => {
            const url = String(input);
            if (url.endsWith('/robots.txt')) {
              return new Response(robotsBody, { status: 200, headers: { 'content-type': 'text/plain' } });
            }
            if (url.endsWith('/sitemap.xml')) {
              return new Response('<?xml version="1.0"?><urlset></urlset>', {
                status: 200,
                headers: { 'content-type': 'application/xml' }
              });
            }
            return new Response(htmlBody, { status: 200, headers: { 'content-type': 'text/html' } });
          }) as typeof fetch
        });

        const result = await scanner.scanUrl({ url: `https://example-shop-${i}.com` });
        expect(result.diagnostics?.robotsAndSitemap.robotsTxtDisallowsAll).toBe(shouldDisallowAll);
      }
    });

    it('malformed HTML & broken JSON-LD fuzz test (50 adversarial inputs): never throws, score in [0, 100]', async () => {
      const rng = mulberry32(991177);
      const htmlFragments = [
        '<title>Unclosed',
        '<meta name="description" content="a" />',
        '<script type="application/ld+json">{ invalid json ::: }</script>',
        '<script type="application/ld+json">[]</script>',
        '<script type="application/ld+json">null</script>',
        '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"<svg/onload=1>"}</script>',
        '<meta property="og:image" content="javascript:alert(1)">',
        '<!-- broken comment',
        '<h1>\u0000\uFFFD\u202Ertl-test</h1>',
        '<link rel="canonical" href="http://[broken-ipv6">',
        '<div>'.repeat(30)
      ];

      for (let i = 0; i < 50; i++) {
        const parts = Array.from({ length: randInt(rng, 1, 6) }, () => pick(rng, htmlFragments));
        const body = parts.join('\n');

        const scanner = new SiteAuditScanner({
          skipDnsForInjectedFetch: true,
          fetchImpl: (async (input: any) => {
            const url = String(input);
            if (url.endsWith('/robots.txt') || url.endsWith('/sitemap.xml')) {
              return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain' } });
            }
            return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
          }) as typeof fetch
        });

        const result = await scanner.scanUrl({ url: `https://fuzz-site-${i}.example.org` });
        expect(Number.isFinite(result.score)).toBe(true);
        expect(result.score).toBeGreaterThanOrEqual(0);
        expect(result.score).toBeLessThanOrEqual(100);
        expect(Array.isArray(result.findings)).toBe(true);
      }
    });

    it('SSRF IPv4/IPv6 CIDR & URL validation fuzz test (120 randomized private/reserved/malicious inputs)', () => {
      const rng = mulberry32(445566);

      // 100 randomized private/loopback/link-local/RFC1918/CGNAT IPv4 addresses MUST be blocked
      for (let i = 0; i < 100; i++) {
        const rangeType = i % 6;
        let ip: string;
        if (rangeType === 0) ip = `10.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}`;
        else if (rangeType === 1) ip = `127.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}`;
        else if (rangeType === 2) ip = `169.254.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}`;
        else if (rangeType === 3) ip = `172.${randInt(rng, 16, 31)}.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}`;
        else if (rangeType === 4) ip = `192.168.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}`;
        else ip = `100.${randInt(rng, 64, 127)}.${randInt(rng, 0, 255)}.${randInt(rng, 0, 255)}`;

        expect(SecureUrlFetcher.isIpBlocked(ip).blocked).toBe(true);
        // IPv4-mapped IPv6 bypass attempt MUST also be blocked
        expect(SecureUrlFetcher.isIpBlocked(`::ffff:${ip}`).blocked).toBe(true);
      }

      // IPv6 loopback, unspecified, ULA, link-local, multicast MUST be blocked
      for (const ipv6 of ['::', '::1', 'fc00::1', 'fd12:3456:789a::1', 'fe80::1', 'ff02::1', '::ffff:7f00:0001']) {
        expect(SecureUrlFetcher.isIpBlocked(ipv6).blocked).toBe(true);
      }

      // Public IPs remain allowed
      for (const publicIp of ['1.1.1.1', '8.8.8.8', '93.184.216.34']) {
        expect(SecureUrlFetcher.isIpBlocked(publicIp).blocked).toBe(false);
      }

      // Adversarial URL structures fail closed with SecureFetchError
      const badUrls = [
        'http://example.com',
        'javascript:alert(1)',
        'file:///etc/passwd',
        'ftp://example.com/data',
        'https://user:pass@example.com/',
        'https://example.com:8080/',
        'https://example.com:8443/',
        'https://2130706433/',
        'https://0x7f000001/',
        'https://0177.0.0.1/',
        'https://localhost/',
        'https://metadata.google.internal/computeMetadata/v1/'
      ];
      for (const badUrl of badUrls) {
        expect(() => SecureUrlFetcher.validateUrlStructure(badUrl, false)).toThrowError(SecureFetchError);
      }
    });

    it('evaluateSocialDealEligibility fuzz test (100 permutations): strictly blocks prohibited deals', () => {
      const rng = mulberry32(778899);
      const prohibitedKeywords = [
        'Vitamin C Face Serum',
        'Skincare Night Moisturizer',
        'SPF 50 Sunscreen Gel',
        'Whey Protein Supplement',
        'Biotin Hair Growth Capsules',
        'Salicylic Acid Cleanser',
        'Niacinamide Moisturizer',
        'Lip Balm Skincare Combo',
        'Omega 3 Fish Oil Tablets',
        'Ayurvedic Immunity Capsules'
      ];
      const prohibitedCategories = ['Health & Beauty', 'Skincare', 'Skin Care', 'Supplements', 'Medical', 'Pharmacy'];

      for (let i = 0; i < 100; i++) {
        const mode = i % 5;
        let deal: Record<string, unknown>;
        if (mode === 0) {
          deal = {
            id: `deal_fuzz_${i}`,
            title: `${pick(rng, prohibitedKeywords)} #${i}`,
            category: 'Electronics',
            merchant: 'Amazon',
            currentPriceINR: randInt(rng, 199, 4999),
            socialMediaPublishersAllowed: true,
            affiliateUrl: 'https://linksredirect.com/?pub_id=1&url=https://example.com',
            affiliateUrlVerified: true
          };
        } else if (mode === 1) {
          deal = {
            id: `deal_fuzz_${i}`,
            title: `Generic Product Bundle #${i}`,
            category: pick(rng, prohibitedCategories),
            merchant: 'Flipkart',
            currentPriceINR: randInt(rng, 299, 2999),
            socialMediaPublishersAllowed: true,
            affiliateUrl: 'https://linksredirect.com/?pub_id=1&url=https://example.com',
            affiliateUrlVerified: true
          };
        } else if (mode === 2) {
          deal = {
            id: `deal_fuzz_${i}`,
            title: `Wireless Earbuds #${i}`,
            category: 'Electronics',
            merchant: 'Dot & Key',
            currentPriceINR: randInt(rng, 499, 1999),
            socialMediaPublishersAllowed: true,
            affiliateUrl: 'https://linksredirect.com/?pub_id=1&url=https://example.com',
            affiliateUrlVerified: true
          };
        } else if (mode === 3) {
          deal = {
            id: `deal_fuzz_${i}`,
            title: `USB-C Charger #${i}`,
            category: 'Electronics',
            merchant: 'Croma',
            currentPriceINR: pick(rng, [0, -100, NaN, 'free']),
            socialMediaPublishersAllowed: true,
            affiliateUrl: 'https://linksredirect.com/?pub_id=1&url=https://example.com',
            affiliateUrlVerified: true
          };
        } else {
          deal = {
            id: `deal_fuzz_${i}`,
            title: `Mechanical Keyboard #${i}`,
            category: 'Electronics',
            merchant: 'Croma',
            currentPriceINR: randInt(rng, 999, 5999),
            socialMediaPublishersAllowed: pick(rng, [false, null, undefined, 'true']),
            affiliateUrl: 'https://linksredirect.com/?pub_id=1&url=https://example.com',
            affiliateUrlVerified: true
          };
        }

        const verdict = evaluateSocialDealEligibility(deal);
        expect(verdict.allowed).toBe(false);
        expect(verdict.reason).toMatch(/^POLICY_BLOCKED:/);
      }
    });

    it('sanitizeAttributionToken & sanitizeIdentityId fuzz test (120 adversarial strings)', () => {
      const rng = mulberry32(112233);
      const chunks = [
        '<script>alert(1)</script>',
        '../../etc/passwd',
        "'; DROP TABLE users; --",
        '\r\nSet-Cookie: a=1',
        'utm_source=google',
        'SiteFix-2026_v1.2',
        '🚀unicode🔥',
        '   spaces   ',
        'A'.repeat(200)
      ];

      for (let i = 0; i < 120; i++) {
        const raw = `${pick(rng, chunks)}${pick(rng, chunks)}`;
        const tok = sanitizeAttributionToken(raw, 64);
        if (tok !== null) {
          expect(tok.length).toBeLessThanOrEqual(64);
          expect(tok).toMatch(/^[a-z0-9._:/-]+$/);
          expect(tok).not.toContain('<');
          expect(tok).not.toContain('\n');
        }

        const id = sanitizeIdentityId(raw, 120);
        if (id !== null) {
          expect(id.length).toBeLessThanOrEqual(120);
          expect(id).toMatch(/^[A-Za-z0-9._:-]+$/);
          expect(id).not.toContain('<');
          expect(id).not.toContain('\n');
        }
      }
    });
  });

  // ==========================================================================
  // 4. Layer 2: Workspace Import-Boundary & Core TS Hygiene Guardrail Tests
  // ==========================================================================
  describe('Workspace Import-Boundary & Core TS Hygiene Static Guardrail', () => {
    it('blocks forbidden cross-workspace imports, relative escapes, and @ts-ignore in core packages', () => {
      expect(
        checkWorkspaceImportBoundaries(
          `import { something } from '@ai-marketing/backend';`,
          'packages/shared/src/bad.ts'
        )
      ).toHaveLength(1);

      expect(
        checkWorkspaceImportBoundaries(
          `import { db } from '@ai-marketing/backend/src/db';`,
          'packages/frontend/src/App.tsx'
        )
      ).toHaveLength(1);

      expect(
        checkWorkspaceImportBoundaries(
          `import { foo } from '../../../backend/src/foo.js';`,
          'packages/sitefix-core/src/leak.ts'
        )
      ).toHaveLength(1);

      expect(
        checkWorkspaceImportBoundaries(
          `// @ts-ignore bypass type check\nexport const x = 1;`,
          'packages/sitefix-core/src/scanner.ts'
        )
      ).toHaveLength(1);

      expect(
        checkWorkspaceImportBoundaries(
          `// @ts-expect-error bypass\nexport const y = 2;`,
          'packages/shared/src/index.ts'
        )
      ).toHaveLength(1);
    });

    it('permits legal DAG imports and skips test files', () => {
      expect(
        checkWorkspaceImportBoundaries(
          `import { evaluateSocialDealEligibility } from '@ai-marketing/shared';\nimport { SiteAuditScanner } from '@ai-marketing/sitefix-core';`,
          'packages/backend/src/tools/site-audit/site-audit-service.ts'
        )
      ).toEqual([]);

      expect(
        checkWorkspaceImportBoundaries(
          `// @ts-ignore test helper\nimport { x } from '@ai-marketing/backend';`,
          'packages/shared/src/foo.test.ts'
        )
      ).toEqual([]);
    });
  });

  // ==========================================================================
  // 5. Layer 3: Differential Contract Test (Backend SSR vs Static public/tools/*)
  // ==========================================================================
  describe('Backend SSR vs. Static public/tools/*/index.html Differential Contract', () => {
    it('keeps /tools/site-audit SSR and static HTML aligned on checkout & security invariants', () => {
      const staticHtmlPath = path.resolve(REPO_ROOT, 'public/tools/site-audit/index.html');
      expect(fs.existsSync(staticHtmlPath)).toBe(true);

      const staticHtml = fs.readFileSync(staticHtmlPath, 'utf-8');
      const ssrHtml = renderSiteAuditPage(undefined, { allowSandbox: false, isOwnerSession: false });

      for (const html of [staticHtml, ssrHtml]) {
        // Never expose Razorpay sandbox test card digits to public visitors
        expect(html).not.toContain('4100 2800 0000 1007');
        expect(html).toContain('id="checkoutInlineError"');
        expect(html).toContain('https://ai-marketing-organization.onrender.com/tools/site-audit');
      }
    });

    it('keeps all 4 owner tools aligned between renderOwnerToolPage() and public/tools/<slug>/index.html', () => {
      for (const slug of OWNER_TOOL_SLUGS) {
        const staticPath = path.resolve(REPO_ROOT, `public/tools/${slug}/index.html`);
        expect(fs.existsSync(staticPath)).toBe(true);

        const staticHtml = fs.readFileSync(staticPath, 'utf-8');
        const ssrHtml = renderOwnerToolPage(slug, {
          apiBaseUrl: 'https://ai-marketing-organization.onrender.com',
          canonicalOrigin: 'https://ai-marketing-organization.onrender.com'
        });

        for (const html of [staticHtml, ssrHtml]) {
          expect(html).not.toContain('4100 2800 0000 1007');
          expect(html).toContain(`/tools/${slug}`);
          expect(html).toContain('/api/v1/public/scan');
          expect(html).toContain('https://ai-marketing-organization.onrender.com');
        }
      }
    });
  });
});
