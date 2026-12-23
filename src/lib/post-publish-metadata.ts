import type { ImageSpec } from "@/lib/platform-specs";

export type InstagramPublishContentType = "feed" | "reel" | "story" | "carousel";

export type TrialReelGraduationStrategy = "MANUAL" | "SS_PERFORMANCE";

/**
 * A call-to-action button on a Facebook Page post (for example a WhatsApp
 * button). `type` is Facebook's call_to_action type; `link` is where the
 * button leads, for example https://wa.me/17544446729?text=DESTINY.
 */
export type StoredCallToAction = {
  type: string;
  link: string;
};

export function normalizeCallToAction(value: unknown): StoredCallToAction | undefined {
  if (!isRecord(value)) return undefined;
  const rawType = typeof value.type === "string" ? value.type.trim().toUpperCase() : "";
  const rawLink = typeof value.link === "string"
    ? value.link.trim()
    : typeof value.url === "string"
      ? value.url.trim()
      : "";
  if (!/^[A-Z][A-Z0-9_]{1,40}$/.test(rawType)) return undefined;
  try {
    const url = new URL(rawLink);
    if (url.protocol !== "https:") return undefined;
  } catch {
    return undefined;
  }
  return { type: rawType, link: rawLink };
}

/** Builds a WhatsApp chat link, with optional prefilled text. Digits only in the number. */
export function buildWhatsAppLink(phoneNumber: string, text?: string): string {
  const digits = phoneNumber.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) {
    throw new Error("A WhatsApp number needs 8 to 15 digits including the country code.");
  }
  const base = `https://wa.me/${digits}`;
  return text && text.trim() ? `${base}?text=${encodeURIComponent(text.trim())}` : base;
}

export type StoredPlatformOverride = {
  caption?: string;
  firstComment?: string;
  format?: string;
  collaborators?: string[];
  /** Facebook only: button on the post. Needs a link post; see the Facebook provider. */
  callToAction?: StoredCallToAction;
  /**
   * Instagram Trial Reel. When set, the Reel is shown to non-followers first.
   * MANUAL: graduate from the Instagram app. SS_PERFORMANCE: auto-graduate when it performs well.
   */
  trialReel?: TrialReelGraduationStrategy;
};

/**
 * Accepts `true`, "manual", "MANUAL", "ss_performance", "auto", or
 * `{ graduationStrategy }` and returns a Meta graduation strategy.
 * `true` maps to MANUAL so nothing reaches followers without a human choice.
 */
export function normalizeTrialReelStrategy(
  value: unknown
): TrialReelGraduationStrategy | undefined {
  if (value === true) return "MANUAL";
  if (isRecord(value)) {
    return normalizeTrialReelStrategy(
      value.graduationStrategy ?? value.graduation_strategy ?? true
    );
  }
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toUpperCase();
  if (normalized === "MANUAL" || normalized === "TRUE") return "MANUAL";
  if (
    normalized === "SS_PERFORMANCE" ||
    normalized === "AUTO" ||
    normalized === "PERFORMANCE"
  ) {
    return "SS_PERFORMANCE";
  }
  return undefined;
}

export type PostPublishMetadata = {
  platformOverrides: Record<string, StoredPlatformOverride>;
  previewSpecs: Record<string, ImageSpec>;
  mediaUrls: string[];
  mediaUrlsByPlatformId: Record<string, string[]>;
  mediaUrlsByPlatformType: Record<string, string[]>;
  mediaUrlByPlatformId: Record<string, string>;
  mediaUrlByPlatformType: Record<string, string>;
};

export type PublishPlatformIdentity = {
  id: string;
  type: string;
};

export function normalizePostPublishMetadata(
  value: unknown
): PostPublishMetadata {
  const record = isRecord(value) ? value : {};
  const mediaUrls = readStringArray(record.mediaUrls);
  const mediaUrlsByPlatformId = readStringArrayMap(record.mediaUrlsByPlatformId);
  const mediaUrlsByPlatformType = readStringArrayMap(record.mediaUrlsByPlatformType);
  const legacyMediaUrlsByPlatformId = readStringMap(record.mediaUrlByPlatformId);
  const legacyMediaUrlsByPlatformType = readStringMap(record.mediaUrlByPlatformType);

  return {
    platformOverrides: readOverrideMap(record.platformOverrides),
    previewSpecs: readPreviewSpecMap(record.previewSpecs),
    mediaUrls,
    mediaUrlsByPlatformId,
    mediaUrlsByPlatformType,
    mediaUrlByPlatformId: mediaUrlsToStringMap(mediaUrlsByPlatformId, legacyMediaUrlsByPlatformId),
    mediaUrlByPlatformType: mediaUrlsToStringMap(mediaUrlsByPlatformType, legacyMediaUrlsByPlatformType),
  };
}

export function resolvePlatformOverride(
  metadata: PostPublishMetadata,
  platform: PublishPlatformIdentity
): StoredPlatformOverride {
  return (
    metadata.platformOverrides[platform.id] ??
    metadata.platformOverrides[platform.type] ??
    {}
  );
}

/**
 * Removes repeated URLs from a media list and keeps the order of the first
 * occurrence of each, so a carousel never shows the same picture twice.
 */
export function uniqueMediaUrls(urls: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of urls) {
    const key = url.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export function resolvePlatformMediaUrls(
  metadata: PostPublishMetadata,
  platform: PublishPlatformIdentity,
  fallbackMediaUrl: string | null | undefined
): string[] {
  return uniqueMediaUrls(resolveRawPlatformMediaUrls(metadata, platform, fallbackMediaUrl));
}

function resolveRawPlatformMediaUrls(
  metadata: PostPublishMetadata,
  platform: PublishPlatformIdentity,
  fallbackMediaUrl: string | null | undefined
): string[] {
  const platformMediaUrls =
    metadata.mediaUrlsByPlatformId[platform.id] ??
    metadata.mediaUrlsByPlatformType[platform.type] ??
    [];

  if (platformMediaUrls.length > 0) {
    return platformMediaUrls;
  }

  if (metadata.mediaUrls.length > 0) {
    return metadata.mediaUrls;
  }

  const legacyUrl =
    metadata.mediaUrlByPlatformId[platform.id] ??
    metadata.mediaUrlByPlatformType[platform.type] ??
    "";
  if (legacyUrl) {
    return [legacyUrl];
  }

  const fallbackUrl = fallbackMediaUrl?.trim();
  return fallbackUrl ? [fallbackUrl] : [];
}

export function resolvePlatformMediaUrl(
  metadata: PostPublishMetadata,
  platform: PublishPlatformIdentity,
  fallbackMediaUrl: string | null | undefined
): string | undefined {
  return (
    resolvePlatformMediaUrls(metadata, platform, fallbackMediaUrl)[0] ??
    undefined
  );
}

export function resolveInstagramContentType(input: {
  platformType: string;
  format?: string | null;
  contentType: string;
  mediaUrlCount?: number;
  trialReel?: TrialReelGraduationStrategy;
}): InstagramPublishContentType | undefined {
  const platformType = input.platformType.toLowerCase();
  if (platformType !== "instagram" && platformType !== "instagram_personal") {
    return undefined;
  }

  const format = input.format?.toLowerCase();
  if (input.trialReel) return "reel";
  if (format === "trial_reel" || format === "trial-reel") return "reel";
  if (format === "story") return "story";
  if (format === "reel") return "reel";
  if (format === "carousel") return "carousel";
  if (format === "feed") return "feed";
  if ((input.mediaUrlCount ?? 0) > 1) return "carousel";
  if (input.contentType === "video" || input.contentType === "avatar_video") {
    return "reel";
  }

  return "feed";
}

function readOverrideMap(value: unknown): Record<string, StoredPlatformOverride> {
  if (!isRecord(value)) return {};
  const output: Record<string, StoredPlatformOverride> = {};

  for (const [key, item] of Object.entries(value)) {
    if (!isRecord(item)) continue;
    const override: StoredPlatformOverride = {};
    if (typeof item.caption === "string") override.caption = item.caption;
    if (typeof item.firstComment === "string") override.firstComment = item.firstComment;
    if (typeof item.format === "string") override.format = item.format;
    if (Array.isArray(item.collaborators)) {
      override.collaborators = item.collaborators.filter(
        (entry): entry is string => typeof entry === "string" && entry.trim().length > 0
      );
    }
    const callToAction = normalizeCallToAction(item.callToAction ?? item.call_to_action);
    if (callToAction) override.callToAction = callToAction;
    const trialReel = normalizeTrialReelStrategy(
      item.trialReel ?? item.trialParams ?? item.trial_params
    ) ?? (
      typeof item.format === "string" &&
      ["trial_reel", "trial-reel"].includes(item.format.toLowerCase())
        ? "MANUAL"
        : undefined
    );
    if (trialReel) override.trialReel = trialReel;
    output[key] = override;
  }

  return output;
}

function readPreviewSpecMap(value: unknown): Record<string, ImageSpec> {
  if (!isRecord(value)) return {};
  const output: Record<string, ImageSpec> = {};

  for (const [key, item] of Object.entries(value)) {
    if (!isRecord(item)) continue;
    if (typeof item.width !== "number" || typeof item.height !== "number") continue;
    output[key] = {
      label: typeof item.label === "string" ? item.label : "Post",
      width: item.width,
      height: item.height,
      aspect: typeof item.aspect === "string" ? item.aspect : `${item.width}:${item.height}`,
      minWidth: typeof item.minWidth === "number" ? item.minWidth : undefined,
      minHeight: typeof item.minHeight === "number" ? item.minHeight : undefined,
      maxSizeMb: typeof item.maxSizeMb === "number" ? item.maxSizeMb : undefined,
    };
  }

  return output;
}

function readStringMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const output: Record<string, string> = {};

  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" && item.trim()) {
      output[key] = item.trim();
    }
  }

  return output;
}

export function readStringArrayMap(value: unknown): Record<string, string[]> {
  if (!isRecord(value)) return {};
  const output: Record<string, string[]> = {};

  for (const [key, item] of Object.entries(value)) {
    const normalized = readStringArray(item);
    if (normalized.length > 0) {
      output[key] = normalized;
    }
  }

  return output;
}

export function readStringArray(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }

  if (!Array.isArray(value)) return [];

  return value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function mediaUrlsToStringMap(
  primary: Record<string, string[]>,
  fallback: Record<string, string>
): Record<string, string> {
  const output: Record<string, string> = { ...fallback };

  for (const [key, urls] of Object.entries(primary)) {
    if (urls.length > 0) {
      output[key] = urls[0];
    }
  }

  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
