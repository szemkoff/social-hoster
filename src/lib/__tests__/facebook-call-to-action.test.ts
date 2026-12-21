import { afterEach, describe, expect, it, vi } from "vitest";

import { FacebookProvider } from "../providers/facebook";
import {
  buildWhatsAppLink,
  normalizeCallToAction,
  normalizePostPublishMetadata,
} from "../post-publish-metadata";

function stubFetch() {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = init?.body;
      calls.push({ url: String(input), body: typeof raw === "string" ? JSON.parse(raw) : {} });
      return new Response(JSON.stringify({ id: "page_post-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    })
  );
  return calls;
}

const link = "https://wa.me/17544446729?text=DESTINY";

describe("Facebook call-to-action button", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("publishes a link post with the button and the same link", async () => {
    const calls = stubFetch();
    const provider = new FacebookProvider({ clientId: "id", clientSecret: "secret" });

    const result = await provider.publishPost("token", {
      text: "DESTINY, a 79' steel explorer yacht.",
      postType: "text",
      extra: { page_id: "123", callToAction: { type: "WHATSAPP_MESSAGE", link } },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/123/feed");
    expect(calls[0].body).toMatchObject({
      message: "DESTINY, a 79' steel explorer yacht.",
      link,
      call_to_action: { type: "WHATSAPP_MESSAGE", value: { link } },
    });
    expect(result.platformPostId).toBe("page_post-1");
  });

  it("refuses to drop images silently when a button is requested", async () => {
    const calls = stubFetch();
    const provider = new FacebookProvider({ clientId: "id", clientSecret: "secret" });

    await expect(
      provider.publishPost("token", {
        text: "With pictures",
        postType: "image",
        mediaUrls: ["https://cdn.example.com/a.jpg"],
        extra: { page_id: "123", callToAction: { type: "WHATSAPP_MESSAGE", link } },
      })
    ).rejects.toThrow(/link post/);
    expect(calls).toHaveLength(0);
  });

  it("leaves posts without a button unchanged", async () => {
    const calls = stubFetch();
    const provider = new FacebookProvider({ clientId: "id", clientSecret: "secret" });

    await provider.publishPost("token", { text: "Plain post", postType: "text", extra: { page_id: "123" } });
    expect(calls[0].body).toEqual({ message: "Plain post" });
  });
});

describe("call-to-action settings", () => {
  it("accepts a type and an https link only", () => {
    expect(normalizeCallToAction({ type: "whatsapp_message", link })).toEqual({
      type: "WHATSAPP_MESSAGE",
      link,
    });
    expect(normalizeCallToAction({ type: "LEARN_MORE", url: "https://example.com/x" })).toEqual({
      type: "LEARN_MORE",
      link: "https://example.com/x",
    });
    expect(normalizeCallToAction({ type: "LEARN_MORE", link: "http://example.com" })).toBeUndefined();
    expect(normalizeCallToAction({ type: "bad type!", link })).toBeUndefined();
    expect(normalizeCallToAction({ type: "LEARN_MORE" })).toBeUndefined();
    expect(normalizeCallToAction("nope")).toBeUndefined();
  });

  it("reads the button from a stored per-channel override", () => {
    const metadata = normalizePostPublishMetadata({
      platformOverrides: {
        facebook: { caption: "Hi", call_to_action: { type: "WHATSAPP_MESSAGE", link } },
        instagram: { caption: "Hi", callToAction: { type: "WHATSAPP_MESSAGE", link: "javascript:alert(1)" } },
      },
    });
    expect(metadata.platformOverrides.facebook.callToAction).toEqual({ type: "WHATSAPP_MESSAGE", link });
    expect(metadata.platformOverrides.instagram.callToAction).toBeUndefined();
  });

  it("builds a WhatsApp link from a phone number", () => {
    expect(buildWhatsAppLink("+1 754-444-6729")).toBe("https://wa.me/17544446729");
    expect(buildWhatsAppLink("+1 754-444-6729", "DESTINY spec sheet")).toBe(
      "https://wa.me/17544446729?text=DESTINY%20spec%20sheet"
    );
    expect(() => buildWhatsAppLink("123")).toThrow(/digits/);
  });
});
