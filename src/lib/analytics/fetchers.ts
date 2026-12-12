// Read-only fetchers for post and account metrics. Each one talks to a single
// source and returns plain numbers; nothing here writes to the database or to
// a social platform.

export type PostMetricValues = {
  impressions: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  clicks: number | null;
  views: number | null;
};

export type ZernioPostMetrics = PostMetricValues & {
  /** The id Zernio returned when the post was created (post_targets.platform_post_id). */
  latePostId: string;
  platform: string;
  platformPostUrl: string | null;
  raw: Record<string, unknown>;
};

const ZERNIO_BASE_URL = "https://zernio.com/api/v1";
const GRAPH_BASE_URL = "https://graph.facebook.com/v21.0";
const YOUTUBE_BASE_URL = "https://www.googleapis.com/youtube/v3";

export class MetricsFetchError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "MetricsFetchError";
  }
}

export function readZernioApiKey(env: Record<string, string | undefined> = process.env): string | null {
  const key =
    env.ZERNIO_API_KEY ||
    env.LATE_API_KEY ||
    env.GETLATE_API_KEY ||
    env.GETLATE_DEV_API_KEY_FREE ||
    "";
  return key.trim() || null;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function getJson(url: string, headers: Record<string, string> = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const error = record(record(body).error);
    const message =
      (typeof error.message === "string" && error.message) ||
      (typeof record(body).error === "string" && (record(body).error as string)) ||
      (typeof record(body).message === "string" && (record(body).message as string)) ||
      `HTTP ${response.status}`;
    throw new MetricsFetchError(message, response.status);
  }
  return record(body);
}

/**
 * Lists metrics for posts created through Zernio since `fromDate` (YYYY-MM-DD).
 * Pages until the reported total is reached or `maxPages` is hit.
 */
export async function fetchZernioPostMetrics(options: {
  apiKey: string;
  fromDate: string;
  maxPages?: number;
}): Promise<ZernioPostMetrics[]> {
  const { apiKey, fromDate } = options;
  const maxPages = options.maxPages ?? 10;
  const limit = 100;
  const results: ZernioPostMetrics[] = [];

  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${ZERNIO_BASE_URL}/analytics?source=late&fromDate=${encodeURIComponent(fromDate)}&limit=${limit}&page=${page}`;
    const body = await getJson(url, { Authorization: `Bearer ${apiKey}` });
    const posts = Array.isArray(body.posts) ? body.posts : [];

    for (const entry of posts) {
      const post = record(entry);
      const latePostId = typeof post.latePostId === "string" ? post.latePostId : "";
      const platform = typeof post.platform === "string" ? post.platform.toLowerCase() : "";
      if (!latePostId || !platform) continue;
      const analytics = record(post.analytics);
      results.push({
        latePostId,
        platform,
        platformPostUrl: typeof post.platformPostUrl === "string" ? post.platformPostUrl : null,
        impressions: num(analytics.impressions),
        reach: num(analytics.reach),
        likes: num(analytics.likes),
        comments: num(analytics.comments),
        shares: num(analytics.shares),
        saves: num(analytics.saves),
        clicks: num(analytics.clicks),
        views: num(analytics.views),
        raw: analytics,
      });
    }

    const total = num(record(body.pagination).total);
    if (posts.length < limit || (total !== null && page * limit >= total)) break;
  }

  return results;
}

/**
 * Reads reactions, comments and shares for one Facebook Page post. Reach and
 * clicks come from post insights, which need the `read_insights` permission;
 * when that call is refused the counts are still returned and reach stays null.
 */
export async function fetchFacebookPostMetrics(options: {
  accessToken: string;
  postId: string;
}): Promise<PostMetricValues & { raw: Record<string, unknown> }> {
  const { accessToken, postId } = options;
  const token = encodeURIComponent(accessToken);
  const fields = "reactions.summary(total_count).limit(0),comments.summary(total_count).limit(0),shares";
  const base = await getJson(
    `${GRAPH_BASE_URL}/${encodeURIComponent(postId)}?fields=${encodeURIComponent(fields)}&access_token=${token}`
  );

  const values: PostMetricValues = {
    impressions: null,
    reach: null,
    likes: num(record(record(base.reactions).summary).total_count),
    comments: num(record(record(base.comments).summary).total_count),
    shares: num(record(base.shares).count) ?? 0,
    saves: null,
    clicks: null,
    views: null,
  };
  const raw: Record<string, unknown> = { post: base };

  try {
    const insights = await getJson(
      `${GRAPH_BASE_URL}/${encodeURIComponent(postId)}/insights?metric=post_impressions,post_impressions_unique,post_clicks&access_token=${token}`
    );
    const data = Array.isArray(insights.data) ? insights.data : [];
    for (const entry of data) {
      const metric = record(entry);
      const first = record(Array.isArray(metric.values) ? metric.values[0] : null);
      const value = num(first.value);
      if (metric.name === "post_impressions") values.impressions = value;
      if (metric.name === "post_impressions_unique") values.reach = value;
      if (metric.name === "post_clicks") values.clicks = value;
    }
    raw.insights = insights;
  } catch (error) {
    raw.insightsError = error instanceof Error ? error.message : String(error);
  }

  return { ...values, raw };
}

/** Follower count of a Facebook Page. */
export async function fetchFacebookPageFollowers(options: {
  accessToken: string;
  pageId: string;
}): Promise<number | null> {
  const body = await getJson(
    `${GRAPH_BASE_URL}/${encodeURIComponent(options.pageId)}?fields=followers_count,fan_count&access_token=${encodeURIComponent(options.accessToken)}`
  );
  return num(body.followers_count) ?? num(body.fan_count);
}

/** Views, likes and comments for up to 50 YouTube videos, keyed by video id. */
export async function fetchYoutubeVideoMetrics(options: {
  accessToken: string;
  videoIds: string[];
}): Promise<Map<string, PostMetricValues & { raw: Record<string, unknown> }>> {
  const out = new Map<string, PostMetricValues & { raw: Record<string, unknown> }>();
  const ids = options.videoIds.filter(Boolean).slice(0, 50);
  if (ids.length === 0) return out;

  const body = await getJson(
    `${YOUTUBE_BASE_URL}/videos?part=statistics&id=${encodeURIComponent(ids.join(","))}`,
    { Authorization: `Bearer ${options.accessToken}` }
  );
  const items = Array.isArray(body.items) ? body.items : [];
  for (const entry of items) {
    const item = record(entry);
    const id = typeof item.id === "string" ? item.id : "";
    if (!id) continue;
    const stats = record(item.statistics);
    out.set(id, {
      impressions: null,
      reach: null,
      likes: num(stats.likeCount),
      comments: num(stats.commentCount),
      shares: null,
      saves: null,
      clicks: null,
      views: num(stats.viewCount),
      raw: stats,
    });
  }
  return out;
}

/** Subscriber count of the channel the token belongs to. */
export async function fetchYoutubeSubscribers(options: { accessToken: string }): Promise<number | null> {
  const body = await getJson(`${YOUTUBE_BASE_URL}/channels?part=statistics&mine=true`, {
    Authorization: `Bearer ${options.accessToken}`,
  });
  const first = record(Array.isArray(body.items) ? body.items[0] : null);
  return num(record(first.statistics).subscriberCount);
}

/** A Facebook Page post id has the form `{pageId}_{postId}`. */
export function facebookPageIdFromPostId(postId: string | null | undefined): string | null {
  if (!postId) return null;
  const [pageId, rest] = postId.split("_");
  return pageId && rest && /^\d+$/.test(pageId) ? pageId : null;
}
