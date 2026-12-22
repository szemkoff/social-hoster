// Scoring and "what works" analysis for published posts. Pure functions: no
// database, no network. The output is advice for the next drafts; it never
// edits or publishes a post.

export type MetricSignals = {
  inquiries: number | null;
  shares: number | null;
  saves: number | null;
  comments: number | null;
  likes: number | null;
  reach: number | null;
};

export type ScoreWeights = {
  inquiries: number;
  shares: number;
  saves: number;
  comments: number;
  likes: number;
};

/** Starting weights. Inquiries count most because they are the business result. */
export const DEFAULT_SCORE_WEIGHTS: ScoreWeights = {
  inquiries: 0.4,
  shares: 0.25,
  saves: 0.15,
  comments: 0.1,
  likes: 0.1,
};

export type PostFeatures = {
  topic: string;
  hookStyle: "question" | "price" | "fact" | "scene";
  captionLength: "short" | "medium" | "long";
  hashtagCount: number;
  showsPrice: boolean;
  format: string;
  weekday: string;
  hourEt: number | null;
};

export type ScoredPost = {
  postId: string;
  platformType: string;
  features: PostFeatures;
  signals: MetricSignals;
  score: number;
};

export type FeatureFinding = {
  feature: keyof PostFeatures;
  value: string;
  posts: number;
  averageScore: number;
  /** averageScore divided by the average of all posts on that channel. */
  lift: number;
};

const SIGNAL_KEYS = ["inquiries", "shares", "saves", "comments", "likes"] as const;

export function median(values: number[]): number {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function topicFromTitle(title: string): string {
  const t = title.toLowerCase();
  if (t.includes("reel")) return "reel";
  if (t.includes("video")) return "video";
  if (t.includes("charter")) return "charter";
  if (t.includes("listing")) return "listing";
  if (t.includes("design") || t.includes("collection")) return "design";
  if (t.includes("series")) return "builder series";
  if (t.includes("jet") || t.includes("flight")) return "private flight";
  return "other";
}

/** Tags a post by what it is, from its title, caption and publish time. */
export function extractPostFeatures(input: {
  title: string | null;
  content: string;
  contentType: string;
  mediaCount?: number;
  publishedAt: Date | null;
  timeZone?: string;
}): PostFeatures {
  const content = input.content ?? "";
  const firstLine = content.trim().split("\n")[0] ?? "";
  const hookStyle: PostFeatures["hookStyle"] = firstLine.includes("?")
    ? "question"
    : /[$€£]\s?\d/.test(firstLine)
      ? "price"
      : /\d/.test(firstLine)
        ? "fact"
        : "scene";
  const length = content.length;
  const format =
    input.contentType === "image" && (input.mediaCount ?? 1) > 1 ? "carousel" : input.contentType;

  let weekday = "";
  let hourEt: number | null = null;
  if (input.publishedAt) {
    const timeZone = input.timeZone ?? "America/New_York";
    weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone }).format(input.publishedAt);
    hourEt = Number(
      new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone }).format(input.publishedAt)
    );
  }

  return {
    topic: topicFromTitle(input.title ?? ""),
    hookStyle,
    captionLength: length < 300 ? "short" : length < 700 ? "medium" : "long",
    hashtagCount: (content.match(/#\w+/g) ?? []).length,
    showsPrice: /[$€£]\s?\d/.test(content),
    format,
    weekday,
    hourEt,
  };
}

/**
 * Scores posts within one channel. Each signal is divided by that channel's
 * median for the signal (or 1 when the median is 0), then weighted. A signal
 * the channel never reports is left out and the remaining weights are
 * rescaled, so channels with fewer signals are not penalised.
 */
export function scorePosts(
  posts: Array<Omit<ScoredPost, "score">>,
  weights: ScoreWeights = DEFAULT_SCORE_WEIGHTS
): ScoredPost[] {
  const byChannel = new Map<string, Array<Omit<ScoredPost, "score">>>();
  for (const post of posts) {
    const list = byChannel.get(post.platformType) ?? [];
    list.push(post);
    byChannel.set(post.platformType, list);
  }

  const scored: ScoredPost[] = [];
  for (const list of byChannel.values()) {
    const reported = SIGNAL_KEYS.filter((key) => list.some((p) => p.signals[key] !== null));
    const weightTotal = reported.reduce((sum, key) => sum + weights[key], 0);
    const medians = Object.fromEntries(
      reported.map((key) => [key, median(list.map((p) => p.signals[key] ?? 0))])
    ) as Record<(typeof SIGNAL_KEYS)[number], number>;

    for (const post of list) {
      let score = 0;
      if (weightTotal > 0) {
        for (const key of reported) {
          const base = medians[key] > 0 ? medians[key] : 1;
          score += ((post.signals[key] ?? 0) / base) * (weights[key] / weightTotal);
        }
      }
      scored.push({ ...post, score: Math.round(score * 100) / 100 });
    }
  }
  return scored;
}

/**
 * Compares feature values within each channel and returns the ones backed by
 * at least `minPosts` posts, best lift first. With little data the list is
 * short on purpose: a pattern seen on one or two posts is not a finding.
 */
export function findWhatWorks(scored: ScoredPost[], minPosts = 3): Array<FeatureFinding & { platformType: string }> {
  const findings: Array<FeatureFinding & { platformType: string }> = [];
  const channels = new Set(scored.map((p) => p.platformType));
  const features: Array<keyof PostFeatures> = ["topic", "hookStyle", "captionLength", "showsPrice", "format", "weekday"];

  for (const platformType of channels) {
    const list = scored.filter((p) => p.platformType === platformType);
    const channelAverage = list.reduce((sum, p) => sum + p.score, 0) / list.length;
    if (!(channelAverage > 0)) continue;

    for (const feature of features) {
      const groups = new Map<string, number[]>();
      for (const post of list) {
        const value = String(post.features[feature]);
        if (!value) continue;
        const group = groups.get(value) ?? [];
        group.push(post.score);
        groups.set(value, group);
      }
      if (groups.size < 2) continue;
      for (const [value, scores] of groups) {
        if (scores.length < minPosts) continue;
        const averageScore = scores.reduce((a, b) => a + b, 0) / scores.length;
        findings.push({
          platformType,
          feature,
          value,
          posts: scores.length,
          averageScore: Math.round(averageScore * 100) / 100,
          lift: Math.round((averageScore / channelAverage) * 100) / 100,
        });
      }
    }
  }

  return findings.sort((a, b) => b.lift - a.lift);
}
