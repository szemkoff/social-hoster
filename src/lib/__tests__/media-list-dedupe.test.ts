import { describe, expect, it } from "vitest";

import {
  normalizePostPublishMetadata,
  resolvePlatformMediaUrls,
  uniqueMediaUrls,
} from "../post-publish-metadata";

describe("media list de-duplication", () => {
  it("keeps the first occurrence and the original order", () => {
    expect(uniqueMediaUrls(["a.jpg", "b.jpg", "a.jpg", " c.jpg ", "b.jpg", ""])).toEqual([
      "a.jpg",
      "b.jpg",
      "c.jpg",
    ]);
  });

  it("removes a cover image that repeats slide one", () => {
    const metadata = normalizePostPublishMetadata({
      mediaUrls: ["cover.jpg", "cover.jpg", "slide-2.jpg", "slide-3.jpg"],
    });
    expect(resolvePlatformMediaUrls(metadata, { id: "p1", type: "facebook" }, null)).toEqual([
      "cover.jpg",
      "slide-2.jpg",
      "slide-3.jpg",
    ]);
  });

  it("also cleans a per-channel list and the single-image fallback", () => {
    const metadata = normalizePostPublishMetadata({
      mediaUrlsByPlatformType: { instagram: ["x.jpg", "y.jpg", "x.jpg"] },
    });
    expect(resolvePlatformMediaUrls(metadata, { id: "p2", type: "instagram" }, null)).toEqual(["x.jpg", "y.jpg"]);
    expect(resolvePlatformMediaUrls(normalizePostPublishMetadata({}), { id: "p3", type: "linkedin" }, "only.jpg")).toEqual([
      "only.jpg",
    ]);
  });
});
