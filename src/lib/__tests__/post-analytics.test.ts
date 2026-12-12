import { afterEach, describe, expect, it, vi } from "vitest";

import {
  facebookPageIdFromPostId,
  fetchFacebookPostMetrics,
  fetchYoutubeVideoMetrics,
  fetchZernioPostMetrics,
  readZernioApiKey,
} from "../analytics/fetchers";
import { extractPostFeatures, findWhatWorks, median, scorePosts } from "../analytics/score";

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

describe("metrics fetchers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the Zernio key from any supported variable", () => {
    expect(readZernioApiKey({ LATE_API_KEY: " abc " })).toBe("abc");
    expect(readZernioApiKey({ ZERNIO_API_KEY: "z", LATE_API_KEY: "l" })).toBe("z");
    expect(readZernioApiKey({})).toBeNull();
  });

  it("maps Zernio analytics to posts by latePostId and platform", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(String(input));
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer key");
        return json({
          posts: [
            {
              latePostId: "late-1",
              platform: "Instagram",
              platformPostUrl: "https://www.instagram.com/p/x/",
              analytics: { impressions: 100, reach: 80, likes: 9, comments: 1, shares: 2, saves: 3, clicks: 0, views: 0 },
            },
            { latePostId: null, platform: "instagram", analytics: { likes: 5 } },
          ],
          pagination: { page: 1, limit: 100, total: 2 },
        });
      })
    );

    const result = await fetchZernioPostMetrics({ apiKey: "key", fromDate: "2026-11-01" });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("fromDate=2026-11-01");
    expect(urls[0]).toContain("source=late");
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ latePostId: "late-1", platform: "instagram", likes: 9, saves: 3, reach: 80 });
  });

  it("returns Facebook counts even when insights are refused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/insights")) {
          return json({ error: { message: "(#200) Requires read_insights" } }, 403);
        }
        return json({
          reactions: { summary: { total_count: 12 } },
          comments: { summary: { total_count: 3 } },
          shares: { count: 4 },
        });
      })
    );

    const result = await fetchFacebookPostMetrics({ accessToken: "t", postId: "1_2" });
    expect(result).toMatchObject({ likes: 12, comments: 3, shares: 4, reach: null, impressions: null });
    expect(result.raw.insightsError).toContain("read_insights");
  });

  it("reads Facebook reach and clicks when insights are allowed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes("/insights")) {
          return json({
            data: [
              { name: "post_impressions", values: [{ value: 500 }] },
              { name: "post_impressions_unique", values: [{ value: 410 }] },
              { name: "post_clicks", values: [{ value: 22 }] },
            ],
          });
        }
        return json({ reactions: { summary: { total_count: 1 } }, comments: { summary: { total_count: 0 } } });
      })
    );

    const result = await fetchFacebookPostMetrics({ accessToken: "t", postId: "1_2" });
    expect(result).toMatchObject({ impressions: 500, reach: 410, clicks: 22, shares: 0 });
  });

  it("reads YouTube statistics keyed by video id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ items: [{ id: "v1", statistics: { viewCount: "250", likeCount: "7", commentCount: "1" } }] }))
    );
    const result = await fetchYoutubeVideoMetrics({ accessToken: "t", videoIds: ["v1", "v2"] });
    expect(result.get("v1")).toMatchObject({ views: 250, likes: 7, comments: 1 });
    expect(result.has("v2")).toBe(false);
  });

  it("extracts the page id from a Facebook post id", () => {
    expect(facebookPageIdFromPostId("102730778218541_1590492616458479")).toBe("102730778218541");
    expect(facebookPageIdFromPostId("abc")).toBeNull();
    expect(facebookPageIdFromPostId(null)).toBeNull();
  });
});

describe("post scoring", () => {
  const base = { saves: null, inquiries: null, reach: null };
  const features = (topic: string) =>
    extractPostFeatures({
      title: topic,
      content: "A calm morning on the bay.\n\n#AzureYachtGroup",
      contentType: "image",
      publishedAt: new Date("2026-12-04T23:00:00Z"),
    });

  it("computes a median", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBe(0);
  });

  it("tags the opening line, price, format and local time", () => {
    const f = extractPostFeatures({
      title: "Listing · Ferretti 720",
      content: "$2,450,000 and ready in Miami.\n\nTwin MAN engines.\n\n#Ferretti #YachtsForSale",
      contentType: "image",
      mediaCount: 4,
      publishedAt: new Date("2026-12-06T23:00:00Z"),
    });
    expect(f).toMatchObject({
      topic: "listing",
      hookStyle: "price",
      showsPrice: true,
      format: "carousel",
      hashtagCount: 2,
      weekday: "Sun",
      hourEt: 18,
      captionLength: "short",
    });
    expect(extractPostFeatures({ title: null, content: "Ready for summer?", contentType: "text", publishedAt: null }).hookStyle).toBe("question");
  });

  it("scores against the channel median and ignores signals a channel never reports", () => {
    const scored = scorePosts([
      { postId: "a", platformType: "linkedin", features: features("design"), signals: { ...base, likes: 9, comments: 0, shares: 0 } },
      { postId: "b", platformType: "linkedin", features: features("series"), signals: { ...base, likes: 1, comments: 0, shares: 0 } },
      { postId: "c", platformType: "linkedin", features: features("series"), signals: { ...base, likes: 2, comments: 0, shares: 0 } },
    ]);
    const byId = Object.fromEntries(scored.map((p) => [p.postId, p.score]));
    expect(byId.a).toBeGreaterThan(byId.c);
    expect(byId.c).toBeGreaterThan(byId.b);
    // likes are the only non-zero signal; saves and inquiries are unreported and must not drag scores down
    expect(byId.c).toBeCloseTo((2 / 2) * (0.1 / 0.45), 2);
  });

  it("reports only features backed by enough posts", () => {
    const posts = [
      ...[8, 9, 7].map((likes, i) => ({ postId: `d${i}`, platformType: "linkedin", features: features("design"), signals: { ...base, likes, comments: 0, shares: 0 } })),
      ...[1, 0, 2].map((likes, i) => ({ postId: `s${i}`, platformType: "linkedin", features: features("series"), signals: { ...base, likes, comments: 0, shares: 0 } })),
      { postId: "x", platformType: "linkedin", features: features("charter"), signals: { ...base, likes: 50, comments: 0, shares: 0 } },
    ];
    const findings = findWhatWorks(scorePosts(posts)).filter((f) => f.feature === "topic");
    expect(findings.map((f) => f.value)).toEqual(["design", "builder series"]);
    expect(findings[0].lift).toBeGreaterThan(findings[1].lift);
  });
});
