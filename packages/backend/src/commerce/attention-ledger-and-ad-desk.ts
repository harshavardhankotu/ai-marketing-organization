import { createHash } from 'crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export type InviteVariant = 'instant_join' | 'join_request';

export interface CampaignInviteRecord {
  id: string;
  campaignName: string;
  inviteLink: string;
  variant: InviteVariant;
  aggregateJoins: number;
  createdAt: string;
  updatedAt: string;
}

export interface MemberSnapshotRecord {
  dateKey: string;
  memberCount: number | null;
  officialSource: 'TELEGRAM_BOT_API_GET_CHAT_MEMBER_COUNT';
  publicPreviewViews: number | null;
  previewViewsSource: 'UNOFFICIAL_PREVIEW_SCRAPE' | 'UNKNOWN';
  capturedAt: string;
}

export interface SuggestedPostPolicyResult {
  decision: 'AUTO_DECLINE' | 'QUEUE_FOR_OWNER';
  reasons: string[];
}

export interface SuggestedPostQueueItem {
  id: string;
  suggestedPostId: string;
  chatId: string;
  text: string;
  currency: 'XTR' | 'TON' | 'INR';
  amount: number;
  status: 'PENDING_OWNER_APPROVAL' | 'AUTO_DECLINED' | 'APPROVED' | 'DECLINED' | 'PAID' | 'REFUNDED' | 'FAILED';
  policyReasons: string[];
  createdAt: string;
  updatedAt: string;
}

export interface FiveLineRevenueLedger {
  affiliateInr: number;
  directSponsorshipInr: number;
  siteFixInr: number;
  telegramStarsXtr: number;
  telegramTon: number;
  bankSettledInr: number;
  note: string;
}

export class AttentionLedgerAndAdDesk {
  private static instance: AttentionLedgerAndAdDesk | null = null;
  private d1Repo = D1RevenueRepository.getInstance();

  public static getInstance(): AttentionLedgerAndAdDesk {
    if (!AttentionLedgerAndAdDesk.instance) {
      AttentionLedgerAndAdDesk.instance = new AttentionLedgerAndAdDesk();
    }
    return AttentionLedgerAndAdDesk.instance;
  }

  public static resetInstance(): void {
    AttentionLedgerAndAdDesk.instance = null;
  }

  public static buildInviteId(campaignName: string, variant: InviteVariant): string {
    const hash = createHash('sha256').update(`${campaignName}:${variant}`).digest('hex').slice(0, 20);
    return `tg_invite_${hash}`;
  }

  public async recordCampaignInviteLink(input: {
    campaignName: string;
    inviteLink: string;
    variant: InviteVariant;
  }): Promise<CampaignInviteRecord> {
    const id = AttentionLedgerAndAdDesk.buildInviteId(input.campaignName, input.variant);
    const nowIso = new Date().toISOString();
    const record: CampaignInviteRecord = {
      id,
      campaignName: input.campaignName,
      inviteLink: input.inviteLink,
      variant: input.variant,
      aggregateJoins: 0,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'TELEGRAM_CAMPAIGN_INVITE_LINK', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = json_set(
         durable_events.payload_json,
         '$.inviteLink', ?,
         '$.updatedAt', ?
       )`,
      [id, JSON.stringify(record), input.inviteLink, nowIso]
    );
    return record;
  }

  /**
   * Increments aggregate join counts per campaign invite link without storing personal profiles.
   */
  public async recordCampaignJoinByInviteLink(inviteLink: string): Promise<{ matched: boolean; campaignName?: string }> {
    const cleanLink = String(inviteLink || '').trim();
    if (!cleanLink) return { matched: false };
    const rows = await this.d1Repo.query<{ id: string; payload_json?: string }>(
      'durable_events',
      `SELECT id, payload_json
       FROM durable_events
       WHERE event_type = 'TELEGRAM_CAMPAIGN_INVITE_LINK'
         AND json_extract(payload_json, '$.inviteLink') = ?
       LIMIT 1`,
      [cleanLink]
    );
    const row = rows[0];
    if (!row?.id) return { matched: false };
    const nowIso = new Date().toISOString();
    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events
       SET payload_json = json_set(
         payload_json,
         '$.aggregateJoins', COALESCE(CAST(json_extract(payload_json, '$.aggregateJoins') AS INTEGER), 0) + 1,
         '$.updatedAt', ?
       )
       WHERE id = ?`,
      [nowIso, row.id]
    );
    let campaignName: string | undefined;
    try {
      campaignName = JSON.parse(row.payload_json || '{}').campaignName;
    } catch {}
    return { matched: true, campaignName };
  }

  public async recordMemberSnapshot(input: {
    memberCount: number | null;
    publicPreviewViews?: number | null;
    dateKey?: string;
  }): Promise<MemberSnapshotRecord> {
    const dateKey = input.dateKey || new Date().toISOString().split('T')[0];
    const id = `tg_member_snap_${dateKey}`;
    const snap: MemberSnapshotRecord = {
      dateKey,
      memberCount: input.memberCount !== null && Number.isFinite(input.memberCount) ? Number(input.memberCount) : null,
      officialSource: 'TELEGRAM_BOT_API_GET_CHAT_MEMBER_COUNT',
      publicPreviewViews:
        input.publicPreviewViews !== undefined && input.publicPreviewViews !== null && Number.isFinite(input.publicPreviewViews)
          ? Number(input.publicPreviewViews)
          : null,
      previewViewsSource:
        input.publicPreviewViews !== undefined && input.publicPreviewViews !== null && Number.isFinite(input.publicPreviewViews)
          ? 'UNOFFICIAL_PREVIEW_SCRAPE'
          : 'UNKNOWN',
      capturedAt: new Date().toISOString()
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'TELEGRAM_MEMBER_SNAPSHOT', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [id, JSON.stringify(snap)]
    );
    return snap;
  }

  public async listCampaignInvites(limit = 20): Promise<CampaignInviteRecord[]> {
    const rows = await this.d1Repo.query<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json
       FROM durable_events
       WHERE event_type = 'TELEGRAM_CAMPAIGN_INVITE_LINK'
       ORDER BY created_at DESC
       LIMIT ?`,
      [limit]
    );
    return rows
      .map((r) => {
        try {
          return JSON.parse(r.payload_json || '{}') as CampaignInviteRecord;
        } catch {
          return null;
        }
      })
      .filter((x): x is CampaignInviteRecord => Boolean(x?.id));
  }

  public async getLatestMemberSnapshot(): Promise<MemberSnapshotRecord | null> {
    const row = await this.d1Repo.queryOne<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json
       FROM durable_events
       WHERE event_type = 'TELEGRAM_MEMBER_SNAPSHOT'
       ORDER BY created_at DESC
       LIMIT 1`,
      []
    );
    if (!row?.payload_json) return null;
    try {
      return JSON.parse(row.payload_json) as MemberSnapshotRecord;
    } catch {
      return null;
    }
  }

  public async getFactOnlyMediaKit(): Promise<{
    generatedAt: string;
    baselineSince: string | null;
    officialChannelHandle: string;
    telegramMembers: number | null;
    telegramPreviewViewsUnofficial: number | null;
    verifiedHumanClicks7d: number;
    campaignInvites: CampaignInviteRecord[];
    sponsorshipAdDeskEligible: boolean;
    disclosurePolicy: string;
  }> {
    const [latestSnap, campaigns] = await Promise.all([
      this.getLatestMemberSnapshot(),
      this.listCampaignInvites(20)
    ]);

    let baselineSince: string | null = latestSnap?.dateKey || null;
    try {
      const firstSnap = await this.d1Repo.queryOne<{ created_at?: string }>(
        'durable_events',
        `SELECT created_at FROM durable_events WHERE event_type = 'TELEGRAM_MEMBER_SNAPSHOT' ORDER BY created_at ASC LIMIT 1`,
        []
      );
      if (firstSnap?.created_at) {
        baselineSince = String(firstSnap.created_at).slice(0, 10);
      }
    } catch {}

    let verifiedHumanClicks7d = 0;
    try {
      const clkRow = await this.d1Repo.queryOne<{ cnt: number }>(
        'referral_click_events',
        `SELECT COUNT(*) as cnt
         FROM referral_click_events
         WHERE device_class IN ('human', 'verified_human')
           AND created_at >= datetime('now', '-7 days')`,
        []
      );
      verifiedHumanClicks7d = Number(clkRow?.cnt || 0);
    } catch {}

    const hasRealSnapshot = Boolean(latestSnap && latestSnap.memberCount !== null && latestSnap.memberCount > 0);
    return {
      generatedAt: new Date().toISOString(),
      baselineSince,
      officialChannelHandle: '@PriceDropDealsIndia101',
      telegramMembers: latestSnap?.memberCount ?? null,
      telegramPreviewViewsUnofficial: latestSnap?.publicPreviewViews ?? null,
      verifiedHumanClicks7d,
      campaignInvites: campaigns,
      sponsorshipAdDeskEligible: hasRealSnapshot,
      disclosurePolicy: 'Upfront #Ad / #Sponsored disclosure mandatory on all paid placements. Zero fabricated projections.'
    };
  }

  /**
   * Autonomy Ladder L0/L1 deterministic policy screening for Telegram Suggested Posts.
   */
  public screenSuggestedPostPolicy(post: {
    text?: string;
    url?: string;
    priceInr?: number;
  }): SuggestedPostPolicyResult {
    const reasons: string[] = [];
    const text = String(post?.text || '').trim();
    const url = String(post?.url || '').trim().toLowerCase();

    if (!/(?:^|\s)#(ad|sponsored)\b/i.test(text)) {
      reasons.push('MISSING_UPFRONT_AD_OR_SPONSORED_DISCLOSURE');
    }

    const blockedDomainPattern = /(?:bit\.ly|tinyurl\.com|cutt\.ly|t\.co|1xbet|stake\.com|bet365|binance)/i;
    if (blockedDomainPattern.test(text) || blockedDomainPattern.test(url)) {
      reasons.push('BLOCKED_SHORTENER_OR_POLICY_DOMAIN');
    }

    const prohibitedClaimsPattern = /\b(crypto|bitcoin|casino|gambling|betting|cure|miracle|weight\s*loss\s*pill|steroid|forex\s*signal)\b/i;
    if (prohibitedClaimsPattern.test(text)) {
      reasons.push('PROHIBITED_CRYPTO_GAMBLING_OR_MEDICAL_CLAIM');
    }

    const floorRaw = String(process.env.TELEGRAM_SUGGESTED_POST_FLOOR_INR || '').trim();
    const floorInr = floorRaw ? Number(floorRaw) : 0;
    if (floorInr > 0 && Number(post?.priceInr || 0) < floorInr) {
      reasons.push(`BELOW_OWNER_FLOOR_PRICE_INR_${floorInr}`);
    }

    return {
      decision: reasons.length > 0 ? 'AUTO_DECLINE' : 'QUEUE_FOR_OWNER',
      reasons
    };
  }

  public async enqueueSuggestedPost(input: {
    suggestedPostId: string;
    chatId: string;
    text: string;
    url?: string;
    currency: 'XTR' | 'TON' | 'INR';
    amount: number;
    priceInr?: number;
  }): Promise<SuggestedPostQueueItem> {
    const screening = this.screenSuggestedPostPolicy({
      text: input.text,
      url: input.url,
      priceInr: input.priceInr
    });
    const nowIso = new Date().toISOString();
    const id = `tg_suggested_${createHash('sha256').update(input.suggestedPostId).digest('hex').slice(0, 20)}`;
    const item: SuggestedPostQueueItem = {
      id,
      suggestedPostId: input.suggestedPostId,
      chatId: input.chatId,
      text: input.text,
      currency: input.currency,
      amount: input.amount,
      status: screening.decision === 'AUTO_DECLINE' ? 'AUTO_DECLINED' : 'PENDING_OWNER_APPROVAL',
      policyReasons: screening.reasons,
      createdAt: nowIso,
      updatedAt: nowIso
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'TELEGRAM_SUGGESTED_POST_QUEUE', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [id, JSON.stringify(item)]
    );
    return item;
  }

  public async updateSuggestedPostStatus(
    suggestedPostId: string,
    status: SuggestedPostQueueItem['status']
  ): Promise<void> {
    const id = `tg_suggested_${createHash('sha256').update(suggestedPostId).digest('hex').slice(0, 20)}`;
    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events
       SET payload_json = json_set(payload_json, '$.status', ?, '$.updatedAt', ?)
       WHERE id = ? AND event_type = 'TELEGRAM_SUGGESTED_POST_QUEUE'`,
      [status, new Date().toISOString(), id]
    );
  }

  public async listSuggestedPosts(limit = 20): Promise<SuggestedPostQueueItem[]> {
    const rows = await this.d1Repo.query<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json
       FROM durable_events
       WHERE event_type = 'TELEGRAM_SUGGESTED_POST_QUEUE'
       ORDER BY created_at DESC
       LIMIT ?`,
      [limit]
    );
    return rows
      .map((r) => {
        try {
          return JSON.parse(r.payload_json || '{}') as SuggestedPostQueueItem;
        } catch {
          return null;
        }
      })
      .filter((x): x is SuggestedPostQueueItem => Boolean(x?.id));
  }

  public async generateMerchantPerformanceLetterDraft(merchant: string): Promise<{
    eligible: boolean;
    merchant: string;
    verifiedHumanClicks7d: number;
    draftSubject?: string;
    draftBody?: string;
    reason?: string;
  }> {
    const cleanMerchant = String(merchant || '').trim();
    if (!cleanMerchant) {
      return { eligible: false, merchant: '', verifiedHumanClicks7d: 0, reason: 'MISSING_MERCHANT' };
    }
    const row = await this.d1Repo.queryOne<{ cnt: number }>(
      'referral_click_events',
      `SELECT COUNT(*) as cnt
       FROM referral_click_events
       WHERE device_class IN ('human', 'verified_human')
         AND LOWER(COALESCE(destination_url, '')) LIKE ?
         AND created_at >= datetime('now', '-7 days')`,
      [`%${cleanMerchant.toLowerCase()}%`]
    );
    const clicks = Number(row?.cnt || 0);
    if (clicks <= 0) {
      return {
        eligible: false,
        merchant: cleanMerchant,
        verifiedHumanClicks7d: 0,
        reason: 'NO_VERIFIED_HUMAN_CLICKS_FOR_MERCHANT'
      };
    }

    return {
      eligible: true,
      merchant: cleanMerchant,
      verifiedHumanClicks7d: clicks,
      draftSubject: `${cleanMerchant} Verified Buyer Traffic Summary (Last 7 Days) — Sponsorship Inquiry`,
      draftBody: [
        `Hello ${cleanMerchant} Partnerships Team,`,
        ``,
        `Over the last 7 days, Price Drop Deals (@PriceDropDealsIndia101) recorded ${clicks} verified human outbound clicks to ${cleanMerchant} product listings.`,
        `If you would like to sponsor a featured #Ad placement or verified price-drop alert slot, reply to this draft for owner-approved scheduling and Razorpay invoice link.`,
        ``,
        `Note: Draft only — requires explicit human owner approval before sending.`
      ].join('\n')
    };
  }

  public async getFiveLineRevenueLedger(): Promise<FiveLineRevenueLedger> {
    let affiliateInr = 0;
    let directSponsorshipInr = 0;
    let siteFixInr = 0;
    let telegramStarsXtr = 0;
    let telegramTon = 0;
    let bankSettledInr = 0;

    try {
      const affRow = await this.d1Repo.queryOne<{ total: number }>(
        'affiliate_conversions',
        `SELECT COALESCE(SUM(commission_inr), 0) as total FROM affiliate_conversions WHERE status IN ('APPROVED', 'PAYABLE', 'PAID')`,
        []
      );
      affiliateInr = Number(affRow?.total || 0);
    } catch {}

    try {
      const sfRow = await this.d1Repo.queryOne<{ total: number }>(
        'universal_orders',
        `SELECT COALESCE(SUM(amount_minor), 0) / 100.0 as total
         FROM universal_orders
         WHERE status IN ('PAID', 'FULFILLMENT', 'COMPLETED', 'CAPTURED', 'DELIVERED', 'HUMAN_VERIFIED_PAYMENT')
           AND COALESCE(is_test, 0) = 0`,
        []
      );
      siteFixInr = Number(sfRow?.total || 0);
    } catch {}

    try {
      const txRow = await this.d1Repo.queryOne<{ total: number }>(
        'transactions',
        `SELECT COALESCE(SUM(amount_inr), 0) as total
         FROM transactions
         WHERE classification = 'REAL' AND status = 'SUCCESS'`,
        []
      );
      bankSettledInr = Number(txRow?.total || 0);
    } catch {}

    try {
      const sgRows = await this.d1Repo.query<{ payload_json?: string }>(
        'durable_events',
        `SELECT payload_json FROM durable_events WHERE event_type = 'TELEGRAM_SUGGESTED_POST_QUEUE' AND json_extract(payload_json, '$.status') = 'PAID' LIMIT 100`,
        []
      );
      for (const r of sgRows) {
        try {
          const item = JSON.parse(r.payload_json || '{}') as SuggestedPostQueueItem;
          if (item.currency === 'XTR') telegramStarsXtr += Number(item.amount || 0);
          else if (item.currency === 'TON') telegramTon += Number(item.amount || 0);
          else if (item.currency === 'INR') directSponsorshipInr += Number(item.amount || 0);
        } catch {}
      }
    } catch {}

    return {
      affiliateInr,
      directSponsorshipInr,
      siteFixInr,
      telegramStarsXtr,
      telegramTon,
      bankSettledInr,
      note: 'Stars (XTR), TON, and pending affiliate commissions are strictly excluded from bankSettledInr.'
    };
  }
}
