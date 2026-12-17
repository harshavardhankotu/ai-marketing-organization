import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { app } from '../../src/index.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { clearCampaignComparisonCache } from '../../src/commission/campaign-comparison-page.js';
import { clearSectorHubCache } from '../../src/commission/sector-hub-page.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { applySectorDiverseCap } from '@ai-marketing/shared';
import {
  FreeMultiLlmRouter,
  getOrGenerateBuyerVerdict,
  isStrictVerifiedLaptopDeal,
  verifyGeneratedBuyerOutput
} from '../../src/ai/openai-compatible-provider.js';
import { resetPublicApiCachesForTesting } from '../../src/routes/api.js';

describe('All-Sector Expansion, Free Multi-LLM Router & First-Customer Kit', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    process.env.DATABASE_PATH = ':memory:';
    delete process.env.CLOUDFLARE_D1_DATABASE_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_ALLOW_LIVE;

    closeDb();
    getDb();
    D1Client.resetInstance();
    AutonomousDealDiscoveryEngine.resetInstance();
    YouTubeReviewEnricher.resetInstance();
    GeminiProvider.resetHealthForTesting();
    FreeMultiLlmRouter.resetForTesting();
    clearCampaignComparisonCache();
    clearSectorHubCache();
    resetPublicApiCachesForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb();
    process.env = { ...originalEnv };
    GeminiProvider.resetHealthForTesting();
    FreeMultiLlmRouter.resetForTesting();
  });

  function seedMultiSectorCatalog() {
    const db = getDb();
    const nowIso = new Date().toISOString();

    const insertCamp = db.prepare(`
      INSERT INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, category, payout_model, payout_rate, cookie_days, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 30, 'ACTIVE', ?, ?)
    `);

    // Active campaigns across Laptops/Electronics, Cards, Travel, Home, SaaS, Fashion
    insertCamp.run('4164', 'Vijay Sales', 'vijaysales.com', 'Electronics', 'CPS', '4.31%', nowIso, nowIso);
    insertCamp.run('29847', 'Getscreen Software', 'getscreen.me', 'SaaS', 'CPS', '22.5%', nowIso, nowIso);
    insertCamp.run('4615', 'Axis Credit Card', 'axisbank.com', 'Banking & Finance', 'CPL', '1890', nowIso, nowIso);
    insertCamp.run('5507', 'HDFC Swiggy Credit Card', 'hdfcbank.com', 'Banking & Finance', 'CPL', '1829.25', nowIso, nowIso);
    insertCamp.run('4606', 'IDFC FIRST Credit Card', 'idfcfirstbank.com', 'Banking & Finance', 'CPL', '975', nowIso, nowIso);
    insertCamp.run('3801', 'MakeMyTrip', 'makemytrip.com', 'Travel', 'CPS', '112.5', nowIso, nowIso);
    insertCamp.run('5622', 'Air India', 'airindia.com', 'Travel', 'CPS', '375', nowIso, nowIso);
    insertCamp.run('80705', 'EaseMyTrip App', 'play.google.com', 'Travel', 'CPA', '45', nowIso, nowIso);
    insertCamp.run('107', 'Pepperfry', 'pepperfry.com', 'Home & Furniture', 'CPS', '262.5', nowIso, nowIso);
    insertCamp.run('3956', 'Havells India', 'havells.com', 'Electronics', 'CPS', '3.0%', nowIso, nowIso);
    insertCamp.run('7366', 'Oyela', 'oyela.in', 'Fashion', 'CPS', '12.0%', nowIso, nowIso);
    insertCamp.run('6202', 'DreamHost', 'dreamhost.com', 'SaaS & Web', 'CPS', '2000', nowIso, nowIso);

    const insertDeal = db.prepare(`
      INSERT INTO public_deals (
        id, slug, canonical_slug, deal_kind, title, brand, merchant, category,
        sector_code, product_url, affiliate_url, current_price_inr, reference_price_inr,
        discount_percent, availability, verification_status, last_verified_at,
        is_monetizable, product_verified, affiliate_verified, evidence_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'PRODUCT', ?, ?, ?, ?, ?, ?, ?, ?, ?, 20, 'IN_STOCK', 'VERIFIED', ?, 1, 1, 1, ?, ?, ?)
    `);

    const makeEvidence = (ratePercent: number) =>
      JSON.stringify({
        isSeedFallback: false,
        verifiedCommissionRatePercent: ratePercent,
        payoutModel: 'CPS',
        payoutUnit: 'PERCENT'
      });

    // 14 Fashion deals (to prove <=35% cap prevents Fashion monopoly)
    for (let i = 1; i <= 14; i++) {
      insertDeal.run(
        `deal_fashion_${i}`,
        `fashion-jacket-${i}`,
        `fashion-jacket-${i}`,
        `Oyela Ethnic Cotton Kurta Set #${i}`,
        'Oyela',
        'Oyela',
        'Fashion',
        'SECTOR_D_FASHION_LIFESTYLE',
        `https://oyela.in/p/${i}`,
        `https://linksredirect.com/?pub_id=331585&cid=7366&url=https%3A%2F%2Foyela.in%2Fp%2F${i}`,
        1499 + i * 10,
        1999,
        nowIso,
        makeEvidence(12),
        nowIso,
        nowIso
      );
    }

    // 4 Electronics / Laptop deals
    for (let i = 1; i <= 4; i++) {
      insertDeal.run(
        `deal_laptop_${i}`,
        `vijay-laptop-${i}`,
        `vijay-laptop-${i}`,
        `Lenovo IdeaPad Slim 3 Laptop 16GB RAM #${i}`,
        'Lenovo',
        'Vijay Sales',
        'Laptops',
        'SECTOR_B_ELECTRONICS',
        `https://www.vijaysales.com/p/laptop-${i}`,
        `https://linksredirect.com/?pub_id=331585&cid=4164&url=https%3A%2F%2Fwww.vijaysales.com%2Fp%2Flaptop-${i}`,
        47990 + i * 1000,
        59990,
        nowIso,
        makeEvidence(4.31),
        nowIso,
        nowIso
      );
    }

    // 3 Home deals
    for (let i = 1; i <= 3; i++) {
      insertDeal.run(
        `deal_home_${i}`,
        `pepperfry-desk-${i}`,
        `pepperfry-desk-${i}`,
        `Pepperfry Work-From-Home Ergonomic Study Desk #${i}`,
        'Pepperfry',
        'Pepperfry',
        'Home & Living',
        'SECTOR_E_HOME_APPLIANCES',
        `https://www.pepperfry.com/p/desk-${i}`,
        `https://linksredirect.com/?pub_id=331585&cid=107&url=https%3A%2F%2Fwww.pepperfry.com%2Fp%2Fdesk-${i}`,
        7499 + i * 200,
        10999,
        nowIso,
        makeEvidence(8),
        nowIso,
        nowIso
      );
    }
  }

  it('1) Balances /api/v1/public/deals (<=35% single sector) and renders /c/laptops + /deals/sector/laptops + /deals/sector/finance-cards + /sitemap.xml', async () => {
    seedMultiSectorCatalog();

    // Unfiltered deals feed should cap fashion to <=35% and surface Laptops + Home
    const dealsRes = await app.request('/api/v1/public/deals?limit=15');
    expect(dealsRes.status).toBe(200);
    const dealsJson = (await dealsRes.json()) as any;
    const items = dealsJson.data?.deals || dealsJson.deals || [];
    expect(items.length).toBeGreaterThanOrEqual(10);
    const fashionCount = items.filter((d: any) => String(d.sectorCode || '').includes('FASHION')).length;
    expect(fashionCount).toBeLessThanOrEqual(Math.ceil(items.length * 0.35) + 1);
    expect(items.some((d: any) => /laptop/i.test(d.title))).toBe(true);
    expect(items.some((d: any) => /pepperfry/i.test(d.merchant))).toBe(true);

    // Flagship laptop calculator pages
    for (const path of ['/c/best-laptops-india', '/c/laptops-under-50000', '/deals/sector/laptops', '/deals/sector/finance-cards']) {
      const res = await app.request(path);
      expect(res.status, `${path} should return HTTP 200`).toBe(200);
      const html = await res.text();
      expect(html).not.toMatch(/AI Marketing Organization/i);
      expect(html).toContain('/go/campaign/');
      expect(html).toContain('FAQPage');
      expect(html).toContain('Who Should Buy');
    }

    // Bidirectional cross-links between laptop hub and laptop calculator
    const laptopsHubHtml = await (await app.request('/deals/sector/laptops')).text();
    expect(laptopsHubHtml).toContain('/c/best-laptops-india');
    const laptopsCalcHtml = await (await app.request('/c/best-laptops-india')).text();
    expect(laptopsCalcHtml).toContain('/deals/sector/electronics');
    expect(laptopsCalcHtml).toContain('Vijay Sales');

    // Sitemap includes new routes
    const sitemapRes = await app.request('/sitemap.xml');
    expect(sitemapRes.status).toBe(200);
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain('/c/best-laptops-india');
    expect(sitemapXml).toContain('/c/laptops-under-50000');
    expect(sitemapXml).toContain('/deals/sector/laptops');
    expect(sitemapXml).toContain('/deals/sector/finance-cards');
  });

  it('2) Enforces FreeMultiLlmRouter fallback order, OpenRouter :free guard, OpenAI opt-in + circuit breaker, and 7-day D1 verdict caching', async () => {
    const groqKey = ['unit_groq', 'fixture_key', 'alpha'].join('_');
    const orKey = ['unit_or', 'fixture_key', 'beta'].join('_');
    const openaiKey = ['unit_openai', 'fixture_key', 'gamma'].join('_');

    process.env.GROQ_API_KEY = ` "${groqKey}" `;
    process.env.OPENROUTER_API_KEY = orKey;
    process.env.OPENROUTER_MODEL = 'openai/gpt-4o-paid-no-free-suffix'; // must be rejected/coerced to :free
    process.env.OPENAI_API_KEY = openaiKey;
    // Note: OPENAI_ALLOW_LIVE is NOT set, so OpenAI must remain disabled

    const router = FreeMultiLlmRouter.getInstance();
    expect(router.openRouterProvider.resolveModel()).toMatch(/:free$/i);
    expect(router.openAiOptionalProvider.isEnabled()).toBe(false);

    // Explicit non-:free model override throws immediately with 0 fetch calls
    const noFetch = vi.fn();
    vi.stubGlobal('fetch', noFetch);
    await expect(
      router.openRouterProvider.generateStructured({
        agentId: 'test_free_guard',
        systemInstruction: 'JSON',
        prompt: 'test',
        modelOverride: 'anthropic/claude-3-opus'
      })
    ).rejects.toThrow(/strictly|Refusing non-free/i);
    expect(noFetch).not.toHaveBeenCalled();

    // Groq fails 429 -> OpenRouter :free succeeds
    const fetchMock = vi.fn(async (url: string, init: any) => {
      if (String(url).includes('api.groq.com')) {
        return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
      }
      if (String(url).includes('openrouter.ai')) {
        const parsedBody = JSON.parse(String(init?.body || '{}'));
        expect(String(parsedBody.model)).toMatch(/:free$/i);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    buyIf: 'Best for salaried buyers spending ₹6,000+ monthly on Swiggy and HDFC-eligible categories.',
                    skipIf: 'Skip if your monthly card spend is too low to recover the annual fee.'
                  })
                }
              }
            ],
            usage: { prompt_tokens: 40, completion_tokens: 28, total_tokens: 68 }
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL called: ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const verdict1 = await getOrGenerateBuyerVerdict({
      slug: 'hdfc-swiggy-calculator',
      title: 'HDFC Swiggy Cashback Calculator',
      sectorLabel: 'Cards & Finance',
      partnerNames: ['HDFC Swiggy Credit Card'],
      allowLiveLlm: true
    });
    expect(verdict1.source).toBe('OPENROUTER_FREE');
    expect(verdict1.model).toMatch(/:free$/i);
    expect(router.groqProvider.getStatusSnapshot().circuitOpen).toBe(true);

    // Second call must hit 7-day D1 cache with ZERO extra fetch calls
    const callsBeforeRepeat = fetchMock.mock.calls.length;
    const verdict2 = await getOrGenerateBuyerVerdict({
      slug: 'hdfc-swiggy-calculator',
      title: 'HDFC Swiggy Cashback Calculator',
      sectorLabel: 'Cards & Finance',
      partnerNames: ['HDFC Swiggy Credit Card'],
      allowLiveLlm: true
    });
    expect(verdict2.cached).toBe(true);
    expect(verdict2.buyIf).toBe(verdict1.buyIf);
    expect(fetchMock.mock.calls.length).toBe(callsBeforeRepeat);

    // Enable OPENAI_ALLOW_LIVE=true -> 429 insufficient_quota opens circuit breaker with 0 retries -> falls to DETERMINISTIC
    FreeMultiLlmRouter.resetForTesting();
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    process.env.OPENAI_API_KEY = openaiKey;
    process.env.OPENAI_ALLOW_LIVE = 'true';

    let openAiCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (String(url).includes('api.openai.com')) {
          openAiCalls += 1;
          return new Response(JSON.stringify({ error: { code: 'insufficient_quota' } }), { status: 429 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const fallbackRun1 = await router.generateStructuredWithFallback({
      agentId: 'test_openai_breaker',
      systemInstruction: 'JSON',
      prompt: 'test',
      deterministicFallback: () => ({ ok: true })
    });
    expect(fallbackRun1.providerUsed).toBe('DETERMINISTIC');
    expect(openAiCalls).toBe(1);
    expect(router.openAiOptionalProvider.getStatusSnapshot().circuitOpen).toBe(true);

    // Next call must NOT hit OpenAI at all
    const fallbackRun2 = await router.generateStructuredWithFallback({
      agentId: 'test_openai_breaker_2',
      systemInstruction: 'JSON',
      prompt: 'test',
      deterministicFallback: () => ({ ok: true })
    });
    expect(fallbackRun2.providerUsed).toBe('DETERMINISTIC');
    expect(openAiCalls).toBe(1);

    // /api/v1/quota/locks must expose llmProviders without leaking keys
    const locksRes = await app.request('/api/v1/quota/locks');
    expect(locksRes.status).toBe(200);
    const locksText = await locksRes.text();
    const locksJson = JSON.parse(locksText);
    expect(locksJson.data.llmProviders.fallbackOrder).toEqual([
      'GEMINI_FREE',
      'GROQ_FREE',
      'OPENROUTER_FREE',
      'OPENAI_OPTIONAL',
      'DETERMINISTIC'
    ]);
    expect(locksText).not.toContain(openaiKey);
  });

  it('3) Enforces auth on /api/v1/owner/acquisition-kit and returns 3 attributed replies + 1 SiteFix pitch', async () => {
    seedMultiSectorCatalog();
    const ownerSecret = ['unit_owner_secret', 'fixture', '9999'].join('_');
    process.env.OWNER_API_KEY = ownerSecret;

    const unauth = await app.request('/api/v1/owner/acquisition-kit');
    expect(unauth.status).toBe(401);

    const authRes = await app.request('/api/v1/owner/acquisition-kit', {
      headers: { Authorization: `Bearer ${ownerSecret}` }
    });
    expect(authRes.status).toBe(200);
    const json = (await authRes.json()) as any;
    expect(json.success).toBe(true);
    expect(json.data.communityReplies).toHaveLength(3);
    for (const r of json.data.communityReplies) {
      expect(r.trackedPath).toContain('?r=s');
      expect(r.replyText).toContain('#Affiliate');
    }
    expect(json.data.sitefixOutreachPitch.priceINR).toBe(499);
    expect(json.data.sitefixOutreachPitch.trackedPath).toBe('/sitefix?r=s');
  });

  it('4) Uses Groq openai/gpt-oss-120b default, opens circuit breaker immediately on HTTP 404, and persists quota/breaker state across restarts', async () => {
    const groqKey = ['unit_groq', 'fixture_key', 'delta404'].join('_');
    process.env.GROQ_API_KEY = groqKey;
    delete process.env.GROQ_MODEL;

    const router = FreeMultiLlmRouter.getInstance();
    expect(router.groqProvider.resolveModel()).toBe('openai/gpt-oss-120b');

    // Retired llama-3.3-70b-versatile must auto-substitute to openai/gpt-oss-120b
    process.env.GROQ_MODEL = 'llama-3.3-70b-versatile';
    expect(router.groqProvider.resolveModel()).toBe('openai/gpt-oss-120b');

    let groqCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (String(url).includes('api.groq.com')) {
          groqCalls += 1;
          const body = JSON.parse(String(init?.body || '{}'));
          expect(body.model).toBe('openai/gpt-oss-120b');
          return new Response(
            JSON.stringify({ error: { message: 'model_not_found', code: 'model_not_found' } }),
            { status: 404 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const run1 = await router.generateStructuredWithFallback({
      agentId: 'test_groq_404',
      systemInstruction: 'JSON',
      prompt: 'test',
      deterministicFallback: () => ({ ok: true })
    });
    expect(run1.providerUsed).toBe('DETERMINISTIC');
    expect(groqCalls).toBe(1);
    expect(router.groqProvider.getStatusSnapshot().circuitOpen).toBe(true);
    expect(router.groqProvider.getStatusSnapshot().circuitReason).toBe('HTTP_404_MODEL_RETIRED_OR_MISSING');

    // Wait briefly for D1 persistence, then simulate full process/memory reset (Render restart)
    await new Promise((r) => setTimeout(r, 25));
    FreeMultiLlmRouter.resetForTesting();
    await router.hydrateFromD1(true);

    const hydratedStatus = router.groqProvider.getStatusSnapshot();
    expect(hydratedStatus.usedToday).toBeGreaterThanOrEqual(1);
    expect(hydratedStatus.circuitOpen).toBe(true);

    // Subsequent call after restart must NOT hit Groq again
    const run2 = await router.generateStructuredWithFallback({
      agentId: 'test_groq_after_restart',
      systemInstruction: 'JSON',
      prompt: 'test',
      deterministicFallback: () => ({ ok: true })
    });
    expect(run2.providerUsed).toBe('DETERMINISTIC');
    expect(groqCalls).toBe(1);
  });

  it('5) Rejects Caprese laptop tote bag and ₹0 Acer laptop across laptop matcher, pages, acquisition-kit, and Critic Gate', async () => {
    const db = getDb();
    const nowIso = new Date().toISOString();

    db.prepare(`
      INSERT INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, category, payout_model, payout_rate, cookie_days, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 30, 'ACTIVE', ?, ?)
    `).run('4164', 'Vijay Sales', 'vijaysales.com', 'Electronics', 'CPS', '4.31%', nowIso, nowIso);

    const insertDeal = db.prepare(`
      INSERT INTO public_deals (
        id, slug, canonical_slug, deal_kind, title, brand, merchant, category,
        sector_code, product_url, affiliate_url, current_price_inr, reference_price_inr,
        discount_percent, availability, verification_status, last_verified_at,
        is_monetizable, product_verified, affiliate_verified, evidence_json, created_at, updated_at
      ) VALUES (?, ?, ?, 'PRODUCT', ?, ?, ?, ?, ?, ?, ?, ?, ?, 20, ?, 'VERIFIED', ?, 1, 1, 1, ?, ?, ?)
    `);

    // Trap 1: Caprese Laptop Tote Bag wrongly tagged Laptop / Electronics
    insertDeal.run(
      'deal_caprese_tote',
      'caprese-laptop-tote-bag',
      'caprese-laptop-tote-bag',
      'Caprese Faux Leather Laptop Tote Bag 15.6 Inch',
      'Caprese',
      'Caprese',
      'Laptops',
      'SECTOR_B_ELECTRONICS',
      'https://example.in/caprese-tote',
      'https://linksredirect.com/?pub_id=331585&cid=4164&url=https%3A%2F%2Fexample.in%2Fcaprese-tote',
      1899,
      2999,
      'IN_STOCK',
      nowIso,
      JSON.stringify({ isSeedFallback: false, verifiedCommissionRatePercent: 4.31 }),
      nowIso,
      nowIso
    );

    // Trap 2: ₹0 UNKNOWN stock Acer laptop
    insertDeal.run(
      'deal_acer_zero',
      'acer-aspire-zero-price',
      'acer-aspire-zero-price',
      'Acer Aspire 5 Gaming Laptop 16GB RAM',
      'Acer',
      'Vijay Sales',
      'Laptops',
      'SECTOR_B_ELECTRONICS',
      'https://www.vijaysales.com/acer-aspire-zero',
      'https://linksredirect.com/?pub_id=331585&cid=4164&url=https%3A%2F%2Fwww.vijaysales.com%2Facer-aspire-zero',
      0,
      59990,
      'UNKNOWN',
      nowIso,
      JSON.stringify({ isSeedFallback: false, verifiedCommissionRatePercent: 4.31 }),
      nowIso,
      nowIso
    );

    expect(isStrictVerifiedLaptopDeal({
      title: 'Caprese Faux Leather Laptop Tote Bag',
      merchant: 'Caprese',
      category: 'Laptops',
      current_price_inr: 1899,
      availability: 'IN_STOCK'
    })).toBe(false);
    expect(isStrictVerifiedLaptopDeal({
      title: 'Acer Aspire 5 Laptop',
      merchant: 'Vijay Sales',
      category: 'Laptops',
      current_price_inr: 0,
      availability: 'UNKNOWN'
    })).toBe(false);

    const ownerSecret = ['unit_owner_secret', 'critic', '8888'].join('_');
    process.env.OWNER_API_KEY = ownerSecret;

    const kitRes = await app.request('/api/v1/owner/acquisition-kit', {
      headers: { Authorization: `Bearer ${ownerSecret}` }
    });
    expect(kitRes.status).toBe(200);
    const kitJson = (await kitRes.json()) as any;
    const laptopReply = kitJson.data.communityReplies.find((r: any) => r.id === 'reply_laptops_electronics');
    expect(laptopReply.replyText).not.toMatch(/Caprese|Tote|₹0/i);
    expect(laptopReply.replyText).toContain('Vijay Sales');

    // /c/best-laptops-india & /deals/sector/laptops must NOT surface Caprese Tote Bag or ₹0 Acer
    const calcHtml = await (await app.request('/c/best-laptops-india')).text();
    expect(calcHtml).not.toMatch(/Caprese|Tote Bag/i);
    const hubHtml = await (await app.request('/deals/sector/laptops')).text();
    expect(hubHtml).not.toMatch(/Caprese|Tote Bag|Acer Aspire 5 Gaming Laptop/i);

    // Critic Gate direct unit checks + LLM hallucination auto-rejection (no D1 cache pollution)
    expect(verifyGeneratedBuyerOutput({
      text: 'Grab this Caprese laptop tote bag at ₹0 /c/best-laptops-india #Affiliate #Ad',
      expectedSector: 'laptops',
      requireAffiliateDisclosure: true,
      requireUrl: true
    }).approved).toBe(false);

    process.env.GROQ_API_KEY = ['unit_groq', 'fixture_key', 'critic_test'].join('_');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    buyIf: 'Best for carrying a Caprese laptop tote bag at ₹0 checkout today.',
                    skipIf: 'Skip if out of stock.'
                  })
                }
              }
            ]
          }),
          { status: 200 }
        )
      )
    );

    const safeVerdict = await getOrGenerateBuyerVerdict({
      slug: 'best-laptops-india',
      title: 'Best Laptops in India Calculator',
      sectorLabel: 'Laptops & Computers',
      partnerNames: ['Vijay Sales'],
      allowLiveLlm: true
    });
    expect(safeVerdict.source).toBe('DETERMINISTIC');
    expect(safeVerdict.buyIf).not.toMatch(/Caprese|tote|₹0/i);
    const cachedRows = db.prepare(`SELECT id FROM durable_events WHERE id = 'bv_best-laptops-india'`).all();
    expect(cachedRows).toHaveLength(0);
  });

  it('6) Normalizes legacy sector aliases in sparse 1-sector and 2-sector applySectorDiverseCap()', () => {
    // Sparse 1-sector input preserves all items
    const singleSector = [
      { id: 'f1', sectorCode: 'FASHION' },
      { id: 'f2', sectorCode: 'SECTOR_D_FASHION_LIFESTYLE' },
      { id: 'f3', sectorCode: 'SECTOR_G_LIFESTYLE' },
      { id: 'f4', sectorCode: 'LIFESTYLE' }
    ];
    expect(applySectorDiverseCap(singleSector, { maxShare: 0.35, windowSize: 10 }).map((x) => x.id)).toEqual([
      'f1',
      'f2',
      'f3',
      'f4'
    ]);

    // Sparse 2-sector input with mixed Fashion aliases + Electronics normalizes Fashion to <= maxPerSector in top window
    const twoSector = [
      { id: 'f1', sectorCode: 'FASHION' },
      { id: 'f2', sectorCode: 'SECTOR_D_FASHION_LIFESTYLE' },
      { id: 'f3', sectorCode: 'SECTOR_G_LIFESTYLE' },
      { id: 'f4', sectorCode: 'LIFESTYLE' },
      { id: 'f5', sectorCode: 'APPAREL' },
      { id: 'e1', sectorCode: 'ELECTRONICS' },
      { id: 'e2', sectorCode: 'SECTOR_B_ELECTRONICS' }
    ];
    const balanced = applySectorDiverseCap(twoSector, { maxShare: 0.35, windowSize: 6 });
    // floor(6 * 0.35) = 2 fashion items max before deferred; e1 & e2 surface in top 4
    expect(balanced.slice(0, 4).map((x) => x.id)).toEqual(['f1', 'f2', 'e1', 'e2']);
  });

  it('7) Removes all SQL references to retired legacy tables (affiliate_conversions, affiliate_click_events, sitefix_orders) and invalid column names in runtime source', () => {
    const candidateA = path.resolve(process.cwd(), 'packages/backend/src');
    const candidateB = path.resolve(process.cwd(), 'src');
    const srcDir = fs.existsSync(candidateA) ? candidateA : candidateB;
    expect(fs.existsSync(srcDir)).toBe(true);
    const matches: string[] = [];
    const scanDir = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scanDir(full);
        else if (entry.name.endsWith('.ts')) {
          const content = fs.readFileSync(full, 'utf-8');
          if (/\b(?:FROM|INTO|UPDATE|JOIN)\s+(?:affiliate_conversions|affiliate_click_events|sitefix_orders)\b/i.test(content)) {
            matches.push(path.relative(srcDir, full));
          }
        }
      }
    };
    scanDir(srcDir);
    expect(matches).toEqual([]);
  });

  it('8) Sends reasoning_effort=low, include_reasoning=false, max_completion_tokens=1024 for Groq gpt-oss-120b and recovers cleanly from 400 json_validate_failed', async () => {
    const db = getDb();
    process.env.GROQ_API_KEY = ['unit_groq', 'fixture_key', 'gptoss_400'].join('_');
    delete process.env.GROQ_MODEL;

    const capturedBodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (String(url).includes('api.groq.com')) {
          const parsedBody = JSON.parse(String(init?.body || '{}'));
          capturedBodies.push(parsedBody);
          if (capturedBodies.length === 1) {
            expect(parsedBody.model).toBe('openai/gpt-oss-120b');
            expect(parsedBody.reasoning_effort).toBe('low');
            expect(parsedBody.include_reasoning).toBe(false);
            expect(parsedBody.max_completion_tokens).toBe(1024);
            expect(parsedBody.max_tokens).toBeUndefined();
            expect(parsedBody.response_format).toEqual({ type: 'json_object' });
            return new Response(
              JSON.stringify({
                error: {
                  message: 'Failed to validate JSON.',
                  type: 'invalid_request_error',
                  code: 'json_validate_failed'
                }
              }),
              { status: 400 }
            );
          }

          // Second attempt must omit response_format while retaining gpt-oss reasoning parameters
          expect(parsedBody.reasoning_effort).toBe('low');
          expect(parsedBody.include_reasoning).toBe(false);
          expect(parsedBody.max_completion_tokens).toBe(1024);
          expect(parsedBody.response_format).toBeUndefined();
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content:
                      'Here is the structured buyer note:\n{"buyIf":"Worth it if your monthly Swiggy + dining spend exceeds ₹5,000 across HDFC Swiggy card terms.","skipIf":"Skip if you spend under ₹3,000/month and will not cross annual fee waiver."}\nEnd.'
                  }
                }
              ],
              usage: { prompt_tokens: 40, completion_tokens: 38, total_tokens: 78 }
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const verdict = await getOrGenerateBuyerVerdict({
      slug: 'hdfc-swiggy-calculator',
      title: 'HDFC Swiggy Credit Card Calculator',
      sectorLabel: 'Finance & Credit Cards',
      partnerNames: ['HDFC Swiggy Credit Card'],
      allowLiveLlm: true,
      forceRefresh: true
    });

    expect(capturedBodies).toHaveLength(2);
    expect(verdict.source).toBe('GROQ_FREE');
    expect(verdict.buyIf).toContain('HDFC Swiggy');
    expect(verdict.skipIf).toContain('annual fee waiver');
    expect(FreeMultiLlmRouter.getInstance().groqProvider.getStatusSnapshot().circuitOpen).toBe(false);

    // Wait briefly for fire-and-forget D1 persistence of BUYER_VERDICT_CACHED & LLM_ROUTER_QUOTA_STATE
    await new Promise((r) => setTimeout(r, 30));
    const verdictRow = db
      .prepare(`SELECT event_type, payload_json FROM durable_events WHERE id = 'bv_hdfc-swiggy-calculator'`)
      .get() as any;
    expect(verdictRow?.event_type).toBe('BUYER_VERDICT_CACHED');
    expect(verdictRow?.payload_json).toContain('HDFC Swiggy');

    const quotaRow = db
      .prepare(`SELECT event_type, payload_json FROM durable_events WHERE id = 'llm_router_quota_state_latest'`)
      .get() as any;
    expect(quotaRow?.event_type).toBe('LLM_ROUTER_QUOTA_STATE');
    expect(JSON.parse(quotaRow.payload_json).providers.GROQ_FREE.usedToday).toBeGreaterThanOrEqual(2);
  });
});
