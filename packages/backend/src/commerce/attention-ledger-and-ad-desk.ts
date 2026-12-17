import { createHash } from 'crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export type InviteVariant = 'instant_join' | 'join_request';

export interface CampaignInviteRecord {
  id: string;
  campaignName: string;
  inviteLink: string;
  variant: InviteVariant;
  joinRequestsCount: number;
  confirmedJoinsCount: number;
  aggregateJoins: number;
  createdAt: string;
  updatedAt: string;
}

export interface PendingJoinRequestRecord {
  id: string;
  chatId: string;
  userId: string;
  inviteLink?: string;
  requestedAt: string;
  expiresAt: string;
  status: 'PENDING' | 'APPROVED' | 'APPROVED_AFTER_QUIZ' | 'APPROVED_TIMEOUT';
  selectedSegment?: string;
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
  confirmedPaidCurrency?: 'XTR' | 'TON';
  confirmedPaidAmount?: number;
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
      joinRequestsCount: 0,
      confirmedJoinsCount: 0,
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
   * Deduplicates Telegram webhook updates by update_id in durable_events.
   * Returns true if this update_id is newly claimed, false if already seen.
   */
  public async claimWebhookUpdateId(updateId: number | string): Promise<boolean> {
    const cleanId = String(updateId ?? '').trim();
    if (!cleanId) return true;
    const pk = `tg_upd_${cleanId}`;
    const existing = await this.d1Repo.queryOne<{ id: string }>(
      'durable_events',
      `SELECT id FROM durable_events WHERE id = ? LIMIT 1`,
      [pk]
    );
    if (existing?.id) return false;
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT OR IGNORE INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'TELEGRAM_WEBHOOK_UPDATE_DEDUP', 'org_owner_primary', ?, datetime('now'))`,
      [pk, JSON.stringify({ updateId: cleanId, claimedAt: new Date().toISOString() })]
    );
    return true;
  }

  private async incrementInviteCounter(
    inviteLink: string,
    field: 'joinRequestsCount' | 'confirmedJoinsCount'
  ): Promise<{ matched: boolean; campaignName?: string }> {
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
    if (field === 'confirmedJoinsCount') {
      await this.d1Repo.executeWrite(
        'durable_events',
        `UPDATE durable_events
         SET payload_json = json_set(
           payload_json,
           '$.confirmedJoinsCount', COALESCE(CAST(json_extract(payload_json, '$.confirmedJoinsCount') AS INTEGER), 0) + 1,
           '$.aggregateJoins', COALESCE(CAST(json_extract(payload_json, '$.confirmedJoinsCount') AS INTEGER), 0) + 1,
           '$.updatedAt', ?
         )
         WHERE id = ?`,
        [nowIso, row.id]
      );
    } else {
      await this.d1Repo.executeWrite(
        'durable_events',
        `UPDATE durable_events
         SET payload_json = json_set(
           payload_json,
           '$.joinRequestsCount', COALESCE(CAST(json_extract(payload_json, '$.joinRequestsCount') AS INTEGER), 0) + 1,
           '$.updatedAt', ?
         )
         WHERE id = ?`,
        [nowIso, row.id]
      );
    }
    let campaignName: string | undefined;
    try {
      campaignName = JSON.parse(row.payload_json || '{}').campaignName;
    } catch {}
    return { matched: true, campaignName };
  }

  /**
   * Increments join_requests_count strictly for chat_join_request events (separate from confirmed joins).
   */
  public async recordCampaignJoinRequest(inviteLink: string): Promise<{ matched: boolean; campaignName?: string }> {
    return this.incrementInviteCounter(inviteLink, 'joinRequestsCount');
  }

  /**
   * Increments confirmed_joins_count strictly on a real chat_member non-member -> member transition.
   */
  public async recordCampaignConfirmedJoin(inviteLink: string): Promise<{ matched: boolean; campaignName?: string }> {
    return this.incrementInviteCounter(inviteLink, 'confirmedJoinsCount');
  }

  public async recordCampaignJoinByInviteLink(inviteLink: string): Promise<{ matched: boolean; campaignName?: string }> {
    return this.recordCampaignConfirmedJoin(inviteLink);
  }

  public static buildPendingJoinId(chatId: string | number, userId: string | number): string {
    const hash = createHash('sha256').update(`${chatId}:${userId}`).digest('hex').slice(0, 20);
    return `tg_pending_join_${hash}`;
  }

  /**
   * Persists a pending chat_join_request (+4.5 min expiry) without storing user_chat_id as a permanent DM contact.
   */
  public async recordPendingJoinRequest(input: {
    chatId: string | number;
    userId: string | number;
    inviteLink?: string;
    requestedAt?: string;
    expiresAt?: string;
    status?: 'PENDING' | 'APPROVED_AFTER_QUIZ';
  }): Promise<PendingJoinRequestRecord> {
    const chatId = String(input.chatId);
    const userId = String(input.userId);
    const id = AttentionLedgerAndAdDesk.buildPendingJoinId(chatId, userId);
    const nowMs = Date.now();
    const requestedAt = input.requestedAt || new Date(nowMs).toISOString();
    const expiresAt = input.expiresAt || new Date(nowMs + 4.5 * 60 * 1000).toISOString();
    const record: PendingJoinRequestRecord = {
      id,
      chatId,
      userId,
      ...(input.inviteLink ? { inviteLink: String(input.inviteLink) } : {}),
      requestedAt,
      expiresAt,
      status: input.status || 'PENDING',
      updatedAt: requestedAt
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'TELEGRAM_PENDING_JOIN_REQUEST', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [id, JSON.stringify(record)]
    );
    return record;
  }

  public async completePendingJoinRequestWithSegment(input: {
    chatId: string | number;
    userId: string | number;
    segment: string;
  }): Promise<{ found: boolean; segment: string }> {
    const chatId = String(input.chatId);
    const userId = String(input.userId);
    const id = AttentionLedgerAndAdDesk.buildPendingJoinId(chatId, userId);
    const cleanSegment = String(input.segment || 'skip').trim().toLowerCase() || 'skip';
    const nowIso = new Date().toISOString();
    const existing = await this.d1Repo.queryOne<{ id: string }>(
      'durable_events',
      `SELECT id FROM durable_events WHERE id = ? AND event_type = 'TELEGRAM_PENDING_JOIN_REQUEST' LIMIT 1`,
      [id]
    );
    if (existing?.id) {
      await this.d1Repo.executeWrite(
        'durable_events',
        `UPDATE durable_events
         SET payload_json = json_set(payload_json, '$.status', 'APPROVED', '$.selectedSegment', ?, '$.updatedAt', ?)
         WHERE id = ?`,
        [cleanSegment, nowIso, id]
      );
    }
    // Increment aggregate segment interest counter (no PII / no user_chat_id stored)
    const segId = `tg_seg_${cleanSegment.replace(/[^a-z0-9_]/g, '_')}`;
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'TELEGRAM_JOIN_SEGMENT_AGGREGATE', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = json_set(
         durable_events.payload_json,
         '$.count', COALESCE(CAST(json_extract(durable_events.payload_json, '$.count') AS INTEGER), 0) + 1,
         '$.updatedAt', ?
       )`,
      [segId, JSON.stringify({ segment: cleanSegment, count: 1, updatedAt: nowIso }), nowIso]
    );
    return { found: Boolean(existing?.id), segment: cleanSegment };
  }

  public async listExpiredPendingJoinRequests(nowIso = new Date().toISOString(), limit = 25): Promise<PendingJoinRequestRecord[]> {
    const rows = await this.d1Repo.query<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json
       FROM durable_events
       WHERE event_type = 'TELEGRAM_PENDING_JOIN_REQUEST'
         AND json_extract(payload_json, '$.status') = 'PENDING'
         AND json_extract(payload_json, '$.expiresAt') <= ?
       ORDER BY created_at ASC
       LIMIT ?`,
      [nowIso, limit]
    );
    return rows
      .map((r) => {
        try {
          return JSON.parse(r.payload_json || '{}') as PendingJoinRequestRecord;
        } catch {
          return null;
        }
      })
      .filter((x): x is PendingJoinRequestRecord => Boolean(x?.id));
  }

  public async markPendingJoinRequestTimedOutApproved(id: string): Promise<void> {
    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events
       SET payload_json = json_set(payload_json, '$.status', 'APPROVED_TIMEOUT', '$.updatedAt', ?)
       WHERE id = ? AND event_type = 'TELEGRAM_PENDING_JOIN_REQUEST'`,
      [new Date().toISOString(), id]
    );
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
    snapshotDays: number;
    campaignInvites: CampaignInviteRecord[];
    sponsorshipAdDeskEligible: boolean;
    adDeskStatus: 'ELIGIBLE' | 'BASELINE_BUILDING';
    adDeskProgress: {
      verifiedMemberCount: number;
      minMembers: number;
      snapshotDays: number;
      minSnapshotDays: number;
      attributableClicks: number;
      minClicks: number;
    };
    edgeSeoProxyingStatus: 'ACTIVE_CUSTOM_DOMAIN' | 'REQUIRES_CUSTOM_DOMAIN_ROUTE';
    disclosurePolicy: string;
  }> {
    const [latestSnap, campaigns] = await Promise.all([
      this.getLatestMemberSnapshot(),
      this.listCampaignInvites(20)
    ]);

    let baselineSince: string | null = latestSnap?.dateKey || null;
    let snapshotDays = 0;
    try {
      const snapStats = await this.d1Repo.queryOne<{ first_at?: string; distinct_days?: number }>(
        'durable_events',
        `SELECT MIN(created_at) as first_at, COUNT(DISTINCT COALESCE(json_extract(payload_json, '$.dateKey'), substr(created_at, 1, 10))) as distinct_days
         FROM durable_events
         WHERE event_type = 'TELEGRAM_MEMBER_SNAPSHOT'`,
        []
      );
      if (snapStats?.first_at) {
        baselineSince = String(snapStats.first_at).slice(0, 10);
      }
      snapshotDays = Number(snapStats?.distinct_days || 0);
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

    const minMembers = Math.max(1, Number(process.env.AD_DESK_MIN_MEMBERS || 100));
    const minSnapshotDays = Math.max(1, Number(process.env.AD_DESK_MIN_SNAPSHOT_DAYS || 7));
    const minClicks = Math.max(1, Number(process.env.AD_DESK_MIN_CLICKS || 10));
    const verifiedMemberCount = latestSnap?.memberCount !== null && latestSnap?.memberCount !== undefined
      ? Number(latestSnap.memberCount)
      : 0;

    const sponsorshipAdDeskEligible =
      verifiedMemberCount >= minMembers &&
      snapshotDays >= minSnapshotDays &&
      verifiedHumanClicks7d >= minClicks;

    const edgeSeoProxyingStatus = String(process.env.EDGE_PUBLIC_DOMAIN || '').trim()
      ? 'ACTIVE_CUSTOM_DOMAIN'
      : 'REQUIRES_CUSTOM_DOMAIN_ROUTE';

    return {
      generatedAt: new Date().toISOString(),
      baselineSince,
      officialChannelHandle: '@PriceDropDealsIndia101',
      telegramMembers: latestSnap?.memberCount ?? null,
      telegramPreviewViewsUnofficial: latestSnap?.publicPreviewViews ?? null,
      verifiedHumanClicks7d,
      snapshotDays,
      campaignInvites: campaigns,
      sponsorshipAdDeskEligible,
      adDeskStatus: sponsorshipAdDeskEligible ? 'ELIGIBLE' : 'BASELINE_BUILDING',
      adDeskProgress: {
        verifiedMemberCount,
        minMembers,
        snapshotDays,
        minSnapshotDays,
        attributableClicks: verifiedHumanClicks7d,
        minClicks
      },
      edgeSeoProxyingStatus,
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

  /**
   * Records confirmed Telegram payment strictly from the Telegram service message's actual currency & amount.
   * Never uses the queued proposal estimate and never mixes XTR/TON into INR totals.
   */
  public async markSuggestedPostPaid(input: {
    suggestedPostId: string;
    currency: 'XTR' | 'TON';
    amount: number;
    chatId?: string;
  }): Promise<void> {
    const id = `tg_suggested_${createHash('sha256').update(input.suggestedPostId).digest('hex').slice(0, 20)}`;
    const nowIso = new Date().toISOString();
    const existing = await this.d1Repo.queryOne<{ id: string }>(
      'durable_events',
      `SELECT id FROM durable_events WHERE id = ? AND event_type = 'TELEGRAM_SUGGESTED_POST_QUEUE' LIMIT 1`,
      [id]
    );
    if (existing?.id) {
      await this.d1Repo.executeWrite(
        'durable_events',
        `UPDATE durable_events
         SET payload_json = json_set(
           payload_json,
           '$.status', 'PAID',
           '$.confirmedPaidCurrency', ?,
           '$.confirmedPaidAmount', ?,
           '$.updatedAt', ?
         )
         WHERE id = ? AND event_type = 'TELEGRAM_SUGGESTED_POST_QUEUE'`,
        [input.currency, Number(input.amount || 0), nowIso, id]
      );
    } else {
      const item: SuggestedPostQueueItem = {
        id,
        suggestedPostId: input.suggestedPostId,
        chatId: input.chatId || '',
        text: '',
        currency: input.currency,
        amount: 0,
        confirmedPaidCurrency: input.currency,
        confirmedPaidAmount: Number(input.amount || 0),
        status: 'PAID',
        policyReasons: [],
        createdAt: nowIso,
        updatedAt: nowIso
      };
      await this.d1Repo.executeWrite(
        'durable_events',
        `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
         VALUES (?, 'TELEGRAM_SUGGESTED_POST_QUEUE', 'org_owner_primary', ?, datetime('now'))`,
        [id, JSON.stringify(item)]
      );
    }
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
        'commission_records',
        `SELECT COALESCE(SUM(COALESCE(NULLIF(received_commission_inr, 0), NULLIF(verified_commission_inr, 0), expected_commission_inr, 0)), 0) as total
         FROM commission_records
         WHERE UPPER(COALESCE(status, '')) IN ('APPROVED', 'PAYABLE', 'PAID', 'COMMISSION_APPROVED', 'COMMISSION_PAID', 'VALIDATED', 'CONFIRMED')
            OR UPPER(COALESCE(external_status, '')) IN ('APPROVED', 'PAYABLE', 'PAID')`,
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
      const bankRows = await this.d1Repo.query<{ payload_json?: string }>(
        'durable_events',
        `SELECT payload_json
         FROM durable_events
         WHERE event_type = 'BANK_SETTLEMENT_PROOF'
           AND json_extract(payload_json, '$.status') = 'SETTLED'
         LIMIT 200`,
        []
      );
      for (const r of bankRows) {
        try {
          const proof = JSON.parse(r.payload_json || '{}');
          if (proof.payoutUtr && proof.currency === 'INR' && Number(proof.amountInr) > 0) {
            bankSettledInr += Number(proof.amountInr);
          }
        } catch {}
      }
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
          // Strictly use confirmed Telegram payment event currency & amount, never proposal estimate
          const paidAmt = Number(item.confirmedPaidAmount || 0);
          if (paidAmt <= 0) continue;
          if (item.confirmedPaidCurrency === 'XTR') telegramStarsXtr += paidAmt;
          else if (item.confirmedPaidCurrency === 'TON') telegramTon += paidAmt;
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
      note: 'Stars (XTR), TON, and pending affiliate commissions are strictly excluded from INR & bankSettledInr; bankSettledInr requires explicit BANK_SETTLEMENT_PROOF.'
    };
  }
}
