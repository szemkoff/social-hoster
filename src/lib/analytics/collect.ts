import "server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray } from "drizzle-orm";

import { db } from "@/db";
import { accountMetrics, platforms, postMetrics, posts, postTargets } from "@/db/schema";
import { readAccessToken } from "@/lib/providers/credentials";
import {
  facebookPageIdFromPostId,
  fetchFacebookPageFollowers,
  fetchFacebookPostMetrics,
  fetchYoutubeSubscribers,
  fetchYoutubeVideoMetrics,
  fetchZernioPostMetrics,
  readZernioApiKey,
  type PostMetricValues,
} from "./fetchers";
import {
  DEFAULT_SCORE_WEIGHTS,
  extractPostFeatures,
  findWhatWorks,
  scorePosts,
  type ScoreWeights,
} from "./score";

type PlatformRow = typeof platforms.$inferSelect;

export type MetricsSyncSummary = {
  workspaceId: string;
  startedAt: string;
  completedAt: string;
  targetsConsidered: number;
  postRowsWritten: number;
  accountRowsWritten: number;
  skipped: Array<{ platform: string; reason: string }>;
  errors: Array<{ platform: string; message: string }>;
};

function dayKey(date: Date) {
  return date.toISOString().slice(0, 10);
}

function normalizeType(type: string) {
  const value = type.toLowerCase();
  if (value.startsWith("linkedin")) return "linkedin";
  if (value.startsWith("instagram")) return "instagram";
  return value;
}

async function upsertPostMetric(row: {
  workspaceId: string;
  postId: string;
  platform: PlatformRow;
  platformPostId: string | null;
  source: string;
  values: PostMetricValues;
  raw: Record<string, unknown>;
  now: Date;
}) {
  const capturedOn = dayKey(row.now);
  const values = {
    impressions: row.values.impressions,
    reach: row.values.reach,
    likes: row.values.likes,
    comments: row.values.comments,
    shares: row.values.shares,
    saves: row.values.saves,
    clicks: row.values.clicks,
    views: row.values.views,
  };
  await db
    .insert(postMetrics)
    .values({
      id: randomUUID(),
      workspaceId: row.workspaceId,
      postId: row.postId,
      platformId: row.platform.id,
      platformType: normalizeType(row.platform.type),
      platformPostId: row.platformPostId,
      capturedOn,
      capturedAt: row.now,
      source: row.source,
      ...values,
      raw: row.raw,
    })
    .onConflictDoUpdate({
      target: [postMetrics.postId, postMetrics.platformId, postMetrics.capturedOn],
      // `inquiries` is logged by hand and is deliberately not touched here.
      set: { ...values, capturedAt: row.now, source: row.source, raw: row.raw, platformPostId: row.platformPostId },
    });
}

async function upsertAccountMetric(row: {
  workspaceId: string;
  platform: PlatformRow;
  followers: number | null;
  source: string;
  now: Date;
}) {
  if (row.followers === null) return false;
  await db
    .insert(accountMetrics)
    .values({
      id: randomUUID(),
      workspaceId: row.workspaceId,
      platformId: row.platform.id,
      platformType: normalizeType(row.platform.type),
      capturedOn: dayKey(row.now),
      capturedAt: row.now,
      followers: row.followers,
      source: row.source,
    })
    .onConflictDoUpdate({
      target: [accountMetrics.platformId, accountMetrics.capturedOn],
      set: { followers: row.followers, capturedAt: row.now, source: row.source },
    });
  return true;
}

/**
 * Pulls engagement numbers for the workspace's published posts and stores one
 * snapshot per post, channel and day. Read-only towards the social platforms.
 */
export async function collectPostMetrics(options: {
  workspaceId: string;
  sinceDays?: number;
  now?: Date;
}): Promise<MetricsSyncSummary> {
  const now = options.now ?? new Date();
  const sinceDays = options.sinceDays ?? 60;
  const since = new Date(now.getTime() - sinceDays * 86_400_000);
  const summary: MetricsSyncSummary = {
    workspaceId: options.workspaceId,
    startedAt: now.toISOString(),
    completedAt: now.toISOString(),
    targetsConsidered: 0,
    postRowsWritten: 0,
    accountRowsWritten: 0,
    skipped: [],
    errors: [],
  };

  const rows = await db
    .select({ target: postTargets, platform: platforms, post: posts })
    .from(postTargets)
    .innerJoin(posts, eq(postTargets.postId, posts.id))
    .innerJoin(platforms, eq(postTargets.platformId, platforms.id))
    .where(
      and(
        eq(posts.workspaceId, options.workspaceId),
        eq(postTargets.status, "published"),
        gte(postTargets.publishedAt, since)
      )
    );
  summary.targetsConsidered = rows.length;

  // ── Zernio: Instagram, LinkedIn and anything else published through it ──
  const zernioRows = rows.filter((r) => r.platform.provider !== "direct" && r.target.platformPostId);
  if (zernioRows.length > 0) {
    const apiKey = readZernioApiKey();
    if (!apiKey) {
      summary.skipped.push({ platform: "zernio", reason: "No Zernio API key configured." });
    } else {
      try {
        const metrics = await fetchZernioPostMetrics({ apiKey, fromDate: dayKey(since) });
        const byId = new Map(metrics.map((m) => [`${m.latePostId}:${m.platform}`, m]));
        for (const row of zernioRows) {
          const type = normalizeType(row.platform.type);
          const match = byId.get(`${row.target.platformPostId}:${type}`);
          if (!match) continue;
          await upsertPostMetric({
            workspaceId: options.workspaceId,
            postId: row.post.id,
            platform: row.platform,
            platformPostId: row.target.platformPostId,
            source: "zernio",
            values: match,
            raw: { ...match.raw, platformPostUrl: match.platformPostUrl },
            now,
          });
          summary.postRowsWritten += 1;
        }
      } catch (error) {
        summary.errors.push({ platform: "zernio", message: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  // ── Facebook Pages connected directly ──
  const facebookRows = rows.filter(
    (r) => r.platform.provider === "direct" && normalizeType(r.platform.type) === "facebook" && r.target.platformPostId
  );
  const facebookPages = new Map<string, { platform: PlatformRow; pageId: string; token: string }>();
  for (const row of facebookRows) {
    const token = readAccessToken(row.platform.config);
    if (!token) {
      summary.skipped.push({ platform: row.platform.name, reason: "No stored access token." });
      continue;
    }
    try {
      const result = await fetchFacebookPostMetrics({ accessToken: token, postId: row.target.platformPostId! });
      const { raw, ...values } = result;
      await upsertPostMetric({
        workspaceId: options.workspaceId,
        postId: row.post.id,
        platform: row.platform,
        platformPostId: row.target.platformPostId,
        source: "facebook",
        values,
        raw,
        now,
      });
      summary.postRowsWritten += 1;
      const pageId = facebookPageIdFromPostId(row.target.platformPostId);
      if (pageId) facebookPages.set(row.platform.id, { platform: row.platform, pageId, token });
    } catch (error) {
      summary.errors.push({
        platform: row.platform.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  for (const page of facebookPages.values()) {
    try {
      const followers = await fetchFacebookPageFollowers({ accessToken: page.token, pageId: page.pageId });
      if (await upsertAccountMetric({ workspaceId: options.workspaceId, platform: page.platform, followers, source: "facebook", now })) {
        summary.accountRowsWritten += 1;
      }
    } catch (error) {
      summary.errors.push({ platform: page.platform.name, message: error instanceof Error ? error.message : String(error) });
    }
  }

  // ── YouTube channels connected directly ──
  const youtubeRows = rows.filter(
    (r) => r.platform.provider === "direct" && normalizeType(r.platform.type) === "youtube" && r.target.platformPostId
  );
  const youtubeByPlatform = new Map<string, typeof youtubeRows>();
  for (const row of youtubeRows) {
    const list = youtubeByPlatform.get(row.platform.id) ?? [];
    list.push(row);
    youtubeByPlatform.set(row.platform.id, list);
  }
  for (const list of youtubeByPlatform.values()) {
    const platform = list[0].platform;
    const token = readAccessToken(platform.config);
    if (!token) {
      summary.skipped.push({ platform: platform.name, reason: "No stored access token." });
      continue;
    }
    try {
      for (let i = 0; i < list.length; i += 50) {
        const chunk = list.slice(i, i + 50);
        const metrics = await fetchYoutubeVideoMetrics({
          accessToken: token,
          videoIds: chunk.map((r) => r.target.platformPostId!),
        });
        for (const row of chunk) {
          const match = metrics.get(row.target.platformPostId!);
          if (!match) continue;
          const { raw, ...values } = match;
          await upsertPostMetric({
            workspaceId: options.workspaceId,
            postId: row.post.id,
            platform,
            platformPostId: row.target.platformPostId,
            source: "youtube",
            values,
            raw,
            now,
          });
          summary.postRowsWritten += 1;
        }
      }
      const followers = await fetchYoutubeSubscribers({ accessToken: token });
      if (await upsertAccountMetric({ workspaceId: options.workspaceId, platform, followers, source: "youtube", now })) {
        summary.accountRowsWritten += 1;
      }
    } catch (error) {
      summary.errors.push({ platform: platform.name, message: error instanceof Error ? error.message : String(error) });
    }
  }

  summary.completedAt = new Date().toISOString();
  return summary;
}

/** Sets the hand-logged inquiry count on the latest snapshot of a post on a channel. */
export async function logInquiries(options: {
  workspaceId: string;
  postId: string;
  platformId: string;
  inquiries: number;
}) {
  const latest = await db
    .select({ id: postMetrics.id })
    .from(postMetrics)
    .where(
      and(
        eq(postMetrics.workspaceId, options.workspaceId),
        eq(postMetrics.postId, options.postId),
        eq(postMetrics.platformId, options.platformId)
      )
    )
    .orderBy(desc(postMetrics.capturedOn))
    .limit(1)
    .get();
  if (!latest) return false;
  await db.update(postMetrics).set({ inquiries: options.inquiries }).where(eq(postMetrics.id, latest.id));
  return true;
}

/**
 * Latest snapshot per post and channel, with features, a score and the
 * feature values that beat the channel average. Read-only.
 */
export async function getPostAnalytics(options: {
  workspaceId: string;
  sinceDays?: number;
  weights?: ScoreWeights;
  now?: Date;
}) {
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - (options.sinceDays ?? 60) * 86_400_000);

  const metricRows = await db
    .select()
    .from(postMetrics)
    .where(and(eq(postMetrics.workspaceId, options.workspaceId), gte(postMetrics.capturedAt, since)))
    .orderBy(desc(postMetrics.capturedOn));

  const latest = new Map<string, (typeof metricRows)[number]>();
  // Inquiries are logged on one snapshot; carry the most recent logged value forward.
  const inquiries = new Map<string, number>();
  for (const row of metricRows) {
    const key = `${row.postId}:${row.platformId}`;
    if (!latest.has(key)) latest.set(key, row);
    if (row.inquiries !== null && !inquiries.has(key)) inquiries.set(key, row.inquiries);
  }

  const postIds = Array.from(new Set(Array.from(latest.values()).map((r) => r.postId)));
  const postRows = postIds.length
    ? await db.select().from(posts).where(inArray(posts.id, postIds))
    : [];
  const postById = new Map(postRows.map((p) => [p.id, p]));

  const unscored = Array.from(latest.entries()).flatMap(([key, row]) => {
    const post = postById.get(row.postId);
    if (!post) return [];
    const mediaUrls = Array.isArray(post.metadata?.mediaUrls) ? (post.metadata?.mediaUrls as unknown[]) : [];
    return [
      {
        postId: row.postId,
        platformType: row.platformType,
        features: extractPostFeatures({
          title: post.title,
          content: post.content,
          contentType: post.contentType,
          mediaCount: mediaUrls.length || 1,
          publishedAt: post.publishedAt,
        }),
        signals: {
          inquiries: inquiries.get(key) ?? null,
          shares: row.shares,
          saves: row.saves,
          comments: row.comments,
          likes: row.likes,
          reach: row.reach,
        },
        meta: {
          title: post.title,
          publishedAt: post.publishedAt?.toISOString() ?? null,
          capturedOn: row.capturedOn,
          impressions: row.impressions,
          clicks: row.clicks,
          views: row.views,
          source: row.source,
        },
      },
    ];
  });

  const scored = scorePosts(unscored, options.weights ?? DEFAULT_SCORE_WEIGHTS);
  const metaByKey = new Map(unscored.map((p) => [`${p.postId}:${p.platformType}`, p.meta]));

  const followerRows = await db
    .select()
    .from(accountMetrics)
    .where(and(eq(accountMetrics.workspaceId, options.workspaceId), gte(accountMetrics.capturedAt, since)))
    .orderBy(desc(accountMetrics.capturedOn));

  return {
    weights: options.weights ?? DEFAULT_SCORE_WEIGHTS,
    posts: scored
      .map((p) => ({ ...p, ...metaByKey.get(`${p.postId}:${p.platformType}`) }))
      .sort((a, b) => b.score - a.score),
    whatWorks: findWhatWorks(scored),
    followers: followerRows.map((r) => ({
      platformId: r.platformId,
      platformType: r.platformType,
      capturedOn: r.capturedOn,
      followers: r.followers,
    })),
  };
}
