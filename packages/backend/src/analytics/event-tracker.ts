import { getDb } from '../db/client.js';
import { AnalyticsEventType } from '@ai-marketing/shared';

export interface IngestEventOptions {
  organizationId: string;
  businessId: string;
  campaignId?: string;
  contentAssetId?: string;
  channel: string;
  eventType: AnalyticsEventType;
  userIdentifier?: string;
  revenueINR?: number;
  metadata?: Record<string, any>;
}

export class EventTracker {
  /**
   * @status LEGACY_NON_RUNTIME
   * Local SQLite-only ingestion helper kept strictly for legacy unit tests.
   * Active runtime attribution writes directly to canonical D1 `analytics_events`,
   * `traffic_sessions`, and `durable_events` via `sitefix-funnel-attribution.ts`
   * and `automation-registry-engine.ts`.
   */
  public static ingest(options: IngestEventOptions): string {
    const db = getDb();
    const eventId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    db.transaction(() => {
      // 1. Insert Event
      db.prepare(`
        INSERT INTO analytics_events (
          id, organization_id, business_id, campaign_id, content_asset_id,
          channel, event_type, user_identifier, revenue_inr, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      `).run(
        eventId,
        options.organizationId,
        options.businessId,
        options.campaignId || null,
        options.contentAssetId || null,
        options.channel,
        options.eventType,
        options.userIdentifier || null,
        options.revenueINR || 0,
        JSON.stringify(options.metadata || {})
      );

      // 2. Update Campaign Metrics if applicable
      if (options.campaignId && options.eventType === 'qualified_lead') {
        db.prepare(`
          UPDATE campaigns
          SET achieved_qualified_leads = achieved_qualified_leads + 1,
              updated_at = datetime('now')
          WHERE id = ?
        `).run(options.campaignId);
      }

      // 3. Update Goal Metrics if applicable
      if (options.eventType === 'qualified_lead') {
        db.prepare(`
          UPDATE business_goals
          SET current_value = current_value + 1,
              updated_at = datetime('now')
          WHERE business_id = ? AND status = 'ACTIVE'
        `).run(options.businessId);
      }
    })();

    return eventId;
  }

  public static getDashboardMetrics(businessId: string): {
    impressions: number;
    clicks: number;
    leads: number;
    qualifiedLeads: number;
    appointments: number;
    revenueINR: number;
    spentINR: number;
    cpqlINR: number;
    roas: number;
  } {
    const db = getDb();

    const counts = db.prepare(`
      SELECT 
        event_type, 
        COUNT(*) as count, 
        SUM(revenue_inr) as total_rev
      FROM analytics_events
      WHERE business_id = ?
      GROUP BY event_type
    `).all(businessId) as { event_type: string; count: number; total_rev: number }[];

    const countMap: Record<string, number> = {};
    let revenueINR = 0;

    for (const c of counts) {
      countMap[c.event_type] = c.count;
      revenueINR += c.total_rev || 0;
    }

    const spentRow = db.prepare('SELECT SUM(spent_inr) as total_spent FROM campaigns WHERE business_id = ?').get(businessId) as { total_spent: number } | undefined;
    const spentINR = Number(spentRow?.total_spent || 0);

    const qualifiedLeads = countMap['qualified_lead'] || 0;
    const cpqlINR = qualifiedLeads > 0 ? Math.round(spentINR / qualifiedLeads) : 0;
    const roas = spentINR > 0 ? Number((revenueINR / spentINR).toFixed(2)) : 0;

    return {
      impressions: countMap['impression'] || 0,
      clicks: countMap['click'] || 0,
      leads: countMap['lead'] || 0,
      qualifiedLeads,
      appointments: countMap['appointment'] || 0,
      revenueINR,
      spentINR,
      cpqlINR,
      roas
    };
  }
}