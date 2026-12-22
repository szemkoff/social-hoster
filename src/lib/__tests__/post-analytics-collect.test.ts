import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

let tempDir: string | null = null;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = null;
  }
});

function json(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

async function seed() {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "social-poster-metrics-"));
  vi.stubEnv("DATABASE_URL", path.join(tempDir, "test.db"));
  vi.stubEnv("ZERNIO_API_KEY", "zkey");

  const { db } = await import("@/db");
  const schema = await import("@/db/schema");
  const now = new Date("2026-12-11T12:00:00Z");
  const published = new Date("2026-12-10T23:00:00Z");

  await db.insert(schema.organizations).values({ id: "org", name: "Org", slug: "org", createdAt: now, updatedAt: now } as never);
  await db.insert(schema.workspaces).values({ id: "ws", organizationId: "org", name: "WS", slug: "ws", createdAt: now, updatedAt: now } as never);
  await db.insert(schema.platforms).values([
    { id: "ig", workspaceId: "ws", name: "IG", type: "instagram", provider: "zernio", accountId: "a1", enabled: true, createdAt: now, updatedAt: now },
    { id: "fb", workspaceId: "ws", name: "FB", type: "facebook", provider: "direct", accountId: "p1", enabled: true, config: { credentials: { accessToken: "fbtoken" } }, createdAt: now, updatedAt: now },
  ]);
  await db.insert(schema.posts).values({
    id: "post", workspaceId: "ws", title: "TE UIRA 135 design", content: "Quiet lines.\n\n#Superyacht", contentType: "image",
    status: "published", publishedAt: published, createdAt: now, updatedAt: now,
  });
  await db.insert(schema.postTargets).values([
    { id: "t1", postId: "post", platformId: "ig", status: "published", platformPostId: "late-1", publishedAt: published, createdAt: now },
    { id: "t2", postId: "post", platformId: "fb", status: "published", platformPostId: "111_222", publishedAt: published, createdAt: now },
  ]);
  return { db, schema, now };
}

function stubPlatforms(likes: { instagram: number; facebook: number }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("zernio.com")) {
        return json({
          posts: [{ latePostId: "late-1", platform: "instagram", analytics: { likes: likes.instagram, saves: 4, shares: 2, comments: 1, reach: 300, impressions: 420 } }],
          pagination: { page: 1, limit: 100, total: 1 },
        });
      }
      if (url.includes("/insights")) return json({ error: { message: "no permission" } }, 403);
      if (url.includes("followers_count")) return json({ followers_count: 1500 });
      return json({ reactions: { summary: { total_count: likes.facebook } }, comments: { summary: { total_count: 2 } }, shares: { count: 1 } });
    })
  );
}

describe("collectPostMetrics", () => {
  it("stores one snapshot per post, channel and day and keeps hand-logged inquiries", async () => {
    const { db, schema, now } = await seed();
    const { collectPostMetrics, getPostAnalytics, logInquiries } = await import("../analytics/collect");

    stubPlatforms({ instagram: 10, facebook: 5 });
    const first = await collectPostMetrics({ workspaceId: "ws", now });
    expect(first).toMatchObject({ targetsConsidered: 2, postRowsWritten: 2, accountRowsWritten: 1, errors: [] });

    expect(await logInquiries({ workspaceId: "ws", postId: "post", platformId: "ig", inquiries: 2 })).toBe(true);

    // Same day again with higher numbers: rows are updated in place, inquiries survive.
    stubPlatforms({ instagram: 14, facebook: 6 });
    await collectPostMetrics({ workspaceId: "ws", now: new Date(now.getTime() + 3_600_000) });
    const sameDay = await db.select().from(schema.postMetrics);
    expect(sameDay).toHaveLength(2);
    const ig = sameDay.find((r) => r.platformId === "ig")!;
    expect(ig).toMatchObject({ likes: 14, saves: 4, reach: 300, inquiries: 2, source: "zernio", platformType: "instagram" });
    const fb = sameDay.find((r) => r.platformId === "fb")!;
    expect(fb).toMatchObject({ likes: 6, comments: 2, shares: 1, reach: null, source: "facebook" });

    // Next day: a new snapshot row per channel.
    await collectPostMetrics({ workspaceId: "ws", now: new Date(now.getTime() + 86_400_000) });
    expect(await db.select().from(schema.postMetrics)).toHaveLength(4);
    expect(await db.select().from(schema.accountMetrics)).toHaveLength(2);

    const analytics = await getPostAnalytics({ workspaceId: "ws", now: new Date(now.getTime() + 86_400_000) });
    expect(analytics.posts).toHaveLength(2);
    const igPost = analytics.posts.find((p) => p.platformType === "instagram")!;
    expect(igPost.signals).toMatchObject({ likes: 14, inquiries: 2 });
    expect(igPost.features.topic).toBe("design");
    expect(analytics.followers[0]).toMatchObject({ platformType: "facebook", followers: 1500 });
  });

  it("reports a missing Zernio key instead of failing", async () => {
    const { now } = await seed();
    vi.stubEnv("ZERNIO_API_KEY", "");
    vi.stubEnv("LATE_API_KEY", "");
    vi.stubEnv("GETLATE_API_KEY", "");
    vi.stubEnv("GETLATE_DEV_API_KEY_FREE", "");
    stubPlatforms({ instagram: 1, facebook: 1 });
    const { collectPostMetrics } = await import("../analytics/collect");
    const summary = await collectPostMetrics({ workspaceId: "ws", now });
    expect(summary.skipped).toEqual([{ platform: "zernio", reason: "No Zernio API key configured." }]);
    expect(summary.postRowsWritten).toBe(1);
  });
});
