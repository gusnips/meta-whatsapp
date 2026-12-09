import { afterEach, describe, expect, it, vi } from "vitest";
import { MetaCloudClient } from "./client.ts";
import { MetaCloudApiError, NO_META_CODE, PassthroughUnsupportedError } from "./errors.ts";

const CONFIG = { accessToken: "token-1", graphVersion: "v23.0" };

/** Answers every request with `body` (or what `body` returns for that request). */
type Answer = object | ((url: URL, init: RequestInit) => object);

function stubFetch(body: Answer, status = 200) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const json = typeof body === "function" ? body(url, init) : body;
    return Response.json(json, { status });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function lastCall(fetchMock: ReturnType<typeof stubFetch>): { url: URL; init: RequestInit } {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error("fetch was not called");
  return { url: new URL(String(call[0])), init: call[1] ?? {} };
}

function lastBody(fetchMock: ReturnType<typeof stubFetch>): unknown {
  return JSON.parse(String(lastCall(fetchMock).init.body));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MetaCloudClient config", () => {
  it("sends the access token as Bearer and uses the default Graph version when none is given", async () => {
    const fetchMock = stubFetch({ url: "https://lookaside.example/media" });
    await new MetaCloudClient({ accessToken: "abc" }).getMediaUrl("media-1");
    const { url, init } = lastCall(fetchMock);
    expect(url.href).toBe("https://graph.facebook.com/v26.0/media-1");
    expect(init.headers).toMatchObject({ Authorization: "Bearer abc" });
  });

  it("throws a MetaCloudApiError carrying Meta's code on a Graph error", async () => {
    stubFetch({ error: { code: 131047, message: "Re-engagement message" } }, 400);
    const sent = new MetaCloudClient(CONFIG).sendText({
      phoneNumberId: "pn-1",
      to: "5541999999999",
      text: "hi",
    });
    await expect(sent).rejects.toBeInstanceOf(MetaCloudApiError);
    await expect(sent).rejects.toMatchObject({ code: 131047, httpStatus: 400 });
  });
});

/**
 * We send `phone_number` as the full E.164 (cc + national), matching Meta's doc
 * example. A "(#200) Permissions error" on this endpoint means the NUMBER was
 * refused, not the payload or the token.
 */
describe("MetaCloudClient.addPhoneNumber", () => {
  it("sends phone_number as the full E.164 (cc + national), not national-only", async () => {
    const fetchMock = stubFetch({ id: "pn-created" });
    const result = await new MetaCloudClient(CONFIG).addPhoneNumber("waba-1", {
      countryCode: "55",
      phoneNumber: "41936184543",
      verifiedName: "Test 01",
    });

    expect(result.phoneNumberId).toBe("pn-created");
    expect(lastBody(fetchMock)).toEqual({
      cc: "55",
      phone_number: "5541936184543",
      verified_name: "Test 01",
    });
  });
});

describe("MetaCloudClient.listPhoneNumbers", () => {
  it("reads all pages of one WABA using GET, including the eleventh page", async () => {
    const fetchMock = stubFetch((url, init) => {
      expect(init.method ?? "GET").toBe("GET");
      expect(url.pathname).toBe("/v23.0/waba-1/phone_numbers");
      expect(url.searchParams.get("fields")).toBe(
        "id,display_phone_number,verified_name,name_status,status",
      );
      const page = Number(url.searchParams.get("after") ?? 0);
      url.searchParams.set("after", String(page + 1));
      return {
        data: [{ id: `id${page}`, display_phone_number: "+1 212 555 0100" }],
        ...(page < 10 ? { paging: { next: url.href } } : {}),
      };
    });
    const numbers = await new MetaCloudClient(CONFIG).listPhoneNumbers("waba-1");
    expect(numbers).toHaveLength(11);
    expect(numbers.at(-1)).toMatchObject({ phoneNumberId: "id10", verifiedName: null });
    expect(fetchMock).toHaveBeenCalledTimes(11);
  });

  it.each([
    "https://example.invalid/v23.0/waba-1/phone_numbers?after=next",
    "https://graph.facebook.com/v23.0/other/phone_numbers?after=next",
  ])("refuses a pagination link outside the requested WABA (%s)", async (next) => {
    const fetchMock = stubFetch({ data: [], paging: { next } });
    await expect(new MetaCloudClient(CONFIG).listPhoneNumbers("waba-1")).rejects.toThrow(
      "pagination",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Meta ownership verification", () => {
  it.each([{}, { success: false }])(
    "requires an explicit success even after HTTP 200 (%j)",
    async (body) => {
      stubFetch(body);
      const client = new MetaCloudClient(CONFIG);
      await expect(client.registerNumber("pn-1", "654321")).rejects.toThrow(
        "Meta did not confirm the registration",
      );
      await expect(client.verifyCode("pn-1", "123456")).rejects.toThrow("Meta did not confirm");
      await expect(
        client.requestVerificationCode("pn-1", { method: "SMS", language: "en_US" }),
      ).rejects.toThrow("Meta did not confirm");
    },
  );

  it("asks for the code in the language given", async () => {
    const fetchMock = stubFetch({ success: true });
    await new MetaCloudClient(CONFIG).requestVerificationCode("pn-1", {
      method: "VOICE",
      language: "pt_BR",
    });
    expect(lastCall(fetchMock).url.pathname).toBe("/v23.0/pn-1/request_code");
    expect(lastBody(fetchMock)).toEqual({ code_method: "VOICE", language: "pt_BR" });
  });

  it.each([
    [{ code_verification_status: "VERIFIED", status: "PENDING" }, true],
    [{ code_verification_status: "NOT_VERIFIED", status: "CONNECTED" }, false],
    [
      { code_verification_status: "NOT_VERIFIED", status: "PENDING", name_status: "APPROVED" },
      false,
    ],
    [{ code_verification_status: "EXPIRED" }, false],
  ])("reads ownership status, never display-name approval (%j)", async (response, expected) => {
    const fetchMock = stubFetch(response);
    await expect(new MetaCloudClient(CONFIG).isPhoneNumberVerified("pn-1")).resolves.toBe(expected);
    expect(lastCall(fetchMock).url.searchParams.get("fields")).toBe("code_verification_status");
  });

  it.each([{ name_status: "APPROVED" }, { code_verification_status: "UNKNOWN" }])(
    "fails closed when Meta cannot say whether it verified the number (%j)",
    async (body) => {
      stubFetch(body);
      await expect(new MetaCloudClient(CONFIG).isPhoneNumberVerified("pn-1")).rejects.toThrow();
    },
  );

  it("propagates a network failure instead of treating it as unverified", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network unavailable");
      }),
    );
    await expect(new MetaCloudClient(CONFIG).isPhoneNumberVerified("pn-1")).rejects.toThrow(
      "network unavailable",
    );
  });
});

/**
 * Template names reach Graph only as `[a-z0-9_]` (≤512). Anything else is an
 * opaque `(#100) Invalid parameter` on a live WABA, so the client refuses it.
 */
describe("MetaCloudClient template name guard", () => {
  const draft = {
    language: "en_US",
    category: "MARKETING",
    bodyText: "Hello {{1}}",
    bodyExamples: ["Ana"],
  };

  it.each([
    ["uppercase", "ws_1a2b3c4d_Offer"],
    ["accents", "ws_1a2b3c4d_promoção"],
    ["spaces", "ws_1a2b3c4d_july offer"],
    ["empty", ""],
    ["too long", `ws_1a2b3c4d_${"x".repeat(512)}`],
  ])("rejects a %s template name before calling Graph", async (_label, name) => {
    const fetchMock = stubFetch({ id: "tpl-1", status: "PENDING" });
    const client = new MetaCloudClient(CONFIG);
    await expect(client.createTemplate("waba-1", { ...draft, name })).rejects.toThrow(
      /Invalid Meta template name/,
    );
    await expect(client.deleteTemplate("waba-1", name)).rejects.toThrow(
      /Invalid Meta template name/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates a template with a valid name, its example and its buttons", async () => {
    const fetchMock = stubFetch({ id: "tpl-1", status: "PENDING" });
    await expect(
      new MetaCloudClient(CONFIG).createTemplate("waba-1", {
        ...draft,
        name: "ws_1a2b3c4d_july_offer",
        footerText: "Reply STOP to opt out",
        buttons: [{ type: "URL", text: "Open", url: "https://example.com" }],
      }),
    ).resolves.toEqual({ id: "tpl-1", status: "PENDING" });
    expect(lastBody(fetchMock)).toEqual({
      name: "ws_1a2b3c4d_july_offer",
      language: "en_US",
      category: "MARKETING",
      components: [
        { type: "BODY", text: "Hello {{1}}", example: { body_text: [["Ana"]] } },
        { type: "FOOTER", text: "Reply STOP to opt out" },
        { type: "BUTTONS", buttons: [{ type: "URL", text: "Open", url: "https://example.com" }] },
      ],
    });
  });
});

/**
 * request_contact_info asks a customer who hides their phone to share it (the
 * reply comes back as an inbound `contacts` message). Addressed by `recipient`
 * for a BSUID, `to` otherwise.
 */
describe("MetaCloudClient.sendRequestContactInfo", () => {
  it("addresses a BSUID with recipient and carries the exact interactive shape", async () => {
    const fetchMock = stubFetch({ messages: [{ id: "wamid.GHBM" }] });
    const result = await new MetaCloudClient(CONFIG).sendRequestContactInfo({
      phoneNumberId: "pn-1",
      recipient: "BR.1349",
      bodyText: "Can you share your number?",
    });

    expect(result).toEqual({ wamid: "wamid.GHBM" });
    expect(lastCall(fetchMock).url.pathname).toBe("/v23.0/pn-1/messages");
    expect(lastBody(fetchMock)).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      recipient: "BR.1349",
      type: "interactive",
      interactive: {
        type: "request_contact_info",
        body: { text: "Can you share your number?" },
        action: { name: "request_contact_info" },
      },
    });
  });

  it("refuses to send without any destination", async () => {
    const fetchMock = stubFetch({ messages: [{ id: "wamid.X" }] });
    await expect(
      new MetaCloudClient(CONFIG).sendRequestContactInfo({ phoneNumberId: "pn-1", bodyText: "hi" }),
    ).rejects.toThrow(/destination required/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

/**
 * Quick-reply payloads ride the template send, addressed by the button's index
 * in the template. Meta echoes the payload back in the click webhook.
 */
describe("MetaCloudClient.sendTemplate", () => {
  it("sends each quick reply payload at its index, and the text when it has none", async () => {
    const fetchMock = stubFetch({ messages: [{ id: "wamid.TPL" }] });
    const result = await new MetaCloudClient(CONFIG).sendTemplate({
      phoneNumberId: "pn-1",
      to: "5541999999999",
      templateName: "offer",
      language: "en_US",
      bodyParams: ["Ana"],
      buttons: [
        { type: "URL", text: "See site", url: "https://example.com" },
        { type: "QUICK_REPLY", text: "Tell me more" },
        { type: "QUICK_REPLY", text: "Stop", payload: "optout" },
      ],
    });

    expect(result).toEqual({ wamid: "wamid.TPL" });
    expect(lastBody(fetchMock)).toMatchObject({
      to: "5541999999999",
      type: "template",
      template: {
        name: "offer",
        language: { code: "en_US" },
        components: [
          { type: "body", parameters: [{ type: "text", text: "Ana" }] },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "1",
            parameters: [{ type: "payload", payload: "Tell me more" }],
          },
          {
            type: "button",
            sub_type: "quick_reply",
            index: "2",
            parameters: [{ type: "payload", payload: "optout" }],
          },
        ],
      },
    });
  });

  it("omits components when the template has no variables and no buttons", async () => {
    const fetchMock = stubFetch({ messages: [{ id: "wamid.TPL" }] });
    await new MetaCloudClient(CONFIG).sendTemplate({
      phoneNumberId: "pn-1",
      to: "5541999999999",
      templateName: "welcome",
      language: "en_US",
      bodyParams: [],
      buttons: null,
    });
    expect(lastBody(fetchMock)).toMatchObject({
      template: { name: "welcome", language: { code: "en_US" } },
    });
    expect(lastBody(fetchMock)).not.toHaveProperty("template.components");
  });
});

describe("MetaCloudClient display name reviews", () => {
  const phone = (extra: Record<string, unknown>) => ({
    verified_name: "Acme Fertilizers",
    display_phone_number: "+55 14 95978-1268",
    name_status: "PENDING_REVIEW",
    ...extra,
  });

  it('reads Meta\'s "NONE" change status as no change in flight', async () => {
    stubFetch(phone({ new_name_status: "NONE", new_display_name: "" }));
    const info = await new MetaCloudClient(CONFIG).getPhoneNumber("pn-1");
    expect(info.nameStatus).toBe("PENDING_REVIEW");
    expect(info.newDisplayName).toBeNull();
    expect(info.newNameStatus).toBeNull();
  });

  it("keeps a change still in review", async () => {
    stubFetch(
      phone({
        name_status: "APPROVED",
        new_name_status: "PENDING_REVIEW",
        new_display_name: "Acme",
      }),
    );
    const info = await new MetaCloudClient(CONFIG).getPhoneNumber("pn-1");
    expect(info.newDisplayName).toBe("Acme");
    expect(info.newNameStatus).toBe("PENDING_REVIEW");
  });

  it("submits the name as new_display_name on a POST to the number", async () => {
    const fetchMock = stubFetch({ success: true });
    await new MetaCloudClient(CONFIG).submitDisplayName("pn-1", "Acme Fertilizers");
    const { url, init } = lastCall(fetchMock);
    expect(init.method).toBe("POST");
    expect(url.pathname).toBe("/v23.0/pn-1");
    expect(url.searchParams.get("new_display_name")).toBe("Acme Fertilizers");
  });
});

// A number that stays on the WhatsApp Business app on a phone ("coexistence").
describe("MetaCloudClient: a number that stays on the WhatsApp Business app", () => {
  it("is already registered, so nobody calls /register on it", async () => {
    const fetchMock = stubFetch({ is_on_biz_app: true, platform_type: "CLOUD_API", id: "pn-1" });
    const platform = await new MetaCloudClient(CONFIG).getNumberPlatform("pn-1");
    expect(platform).toEqual({ registered: true, onBusinessApp: true });
    const { url } = lastCall(fetchMock);
    expect(url.pathname).toBe("/v23.0/pn-1");
    expect(url.searchParams.get("fields")).toBe("platform_type,is_on_biz_app");
  });

  it("tells a number only on the API from one that still has to be registered", async () => {
    stubFetch({ is_on_biz_app: false, platform_type: "CLOUD_API" });
    expect(await new MetaCloudClient(CONFIG).getNumberPlatform("pn-1")).toEqual({
      registered: true,
      onBusinessApp: false,
    });

    stubFetch({ platform_type: "NOT_APPLICABLE" });
    expect(await new MetaCloudClient(CONFIG).getNumberPlatform("pn-1")).toEqual({
      registered: false,
      onBusinessApp: false,
    });
  });

  it("asks for the phone's contacts and chats on the number's smb_app_data", async () => {
    const fetchMock = stubFetch({ messaging_product: "whatsapp", request_id: "req-1" });
    const client = new MetaCloudClient(CONFIG);
    await client.requestBusinessAppSync("pn-1", "smb_app_state_sync");
    await client.requestBusinessAppSync("pn-1", "history");

    const calls = fetchMock.mock.calls.map(([url, init]) => [
      new URL(String(url)).pathname,
      init?.method,
      JSON.parse(String(init?.body)),
    ]);
    expect(calls).toEqual([
      [
        "/v23.0/pn-1/smb_app_data",
        "POST",
        { messaging_product: "whatsapp", sync_type: "smb_app_state_sync" },
      ],
      ["/v23.0/pn-1/smb_app_data", "POST", { messaging_product: "whatsapp", sync_type: "history" }],
    ]);
  });
});

describe("MetaCloudClient WABA subscriptions", () => {
  it("unsubscribes the app with DELETE /{waba-id}/subscribed_apps", async () => {
    const fetchMock = stubFetch({ success: true });
    await new MetaCloudClient(CONFIG).unsubscribeAppFromWaba("102290129340398");
    const { url, init } = lastCall(fetchMock);
    expect(init.method).toBe("DELETE");
    expect(url.href).toBe("https://graph.facebook.com/v23.0/102290129340398/subscribed_apps");
    expect(init.headers).toMatchObject({ Authorization: "Bearer token-1" });
  });

  it("fails when Meta does not confirm the unsubscribe", async () => {
    stubFetch({ success: false });
    await expect(new MetaCloudClient(CONFIG).unsubscribeAppFromWaba("waba-1")).rejects.toThrow(
      "Meta did not confirm the unsubscribe",
    );
  });

  it("finds the app it is asked about among the WABA's subscribed apps", async () => {
    stubFetch({
      data: [
        { whatsapp_business_api_data: { id: "other-app", name: "Other" } },
        { whatsapp_business_api_data: { id: "app-1", name: "Ours" } },
      ],
    });
    const client = new MetaCloudClient(CONFIG);
    await expect(client.isAppSubscribedToWaba("waba-1", "app-1")).resolves.toBe(true);
    await expect(client.isAppSubscribedToWaba("waba-1", "app-2")).resolves.toBe(false);
  });
});

describe("MetaCloudClient media", () => {
  it("downloads the bytes with the bearer token", async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    vi.stubGlobal("fetch", fetchMock);
    const bytes = await new MetaCloudClient(CONFIG).downloadMedia("https://lookaside.example/m");
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(fetchMock).toHaveBeenCalledWith("https://lookaside.example/m", {
      headers: { Authorization: "Bearer token-1" },
    });
  });

  it("puts a failed download's HTTP status in httpStatus, never in code", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 404 })),
    );
    await expect(
      new MetaCloudClient(CONFIG).downloadMedia("https://lookaside.example/m"),
    ).rejects.toMatchObject({ code: NO_META_CODE, httpStatus: 404 });
  });

  it("uploads a profile photo on the app's upload session with OAuth auth", async () => {
    const fetchMock = stubFetch((url) =>
      url.pathname.endsWith("/uploads") ? { id: "upload:abc" } : { h: "handle-1" },
    );
    const handle = await new MetaCloudClient(CONFIG).uploadProfilePhoto(
      "app-1",
      new Uint8Array([9, 9]),
      "image/png",
    );
    expect(handle).toBe("handle-1");
    const [session, upload] = fetchMock.mock.calls;
    const sessionUrl = new URL(String(session?.[0]));
    expect(sessionUrl.pathname).toBe("/v23.0/app-1/uploads");
    expect(sessionUrl.searchParams.get("file_length")).toBe("2");
    expect(String(upload?.[0])).toBe("https://graph.facebook.com/v23.0/upload:abc");
    expect(upload?.[1]?.headers).toMatchObject({
      Authorization: "OAuth token-1",
      file_offset: "0",
    });
  });
});

describe("MetaCloudClient with a messages passthrough", () => {
  const passthrough = {
    messagesUrl: "https://partner.example/app/app-123/v3/message",
    authorization: "pt-token",
  };

  it("posts Meta's message body to the passthrough URL with its bare authorization", async () => {
    const fetchMock = stubFetch({ messages: [{ id: "wamid.G1" }] });
    const client = new MetaCloudClient({ ...CONFIG, passthrough });
    const sent = await client.sendText({
      phoneNumberId: "1234567",
      to: "5511988887777",
      text: "hi",
    });

    expect(sent.wamid).toBe("wamid.G1");
    const { url, init } = lastCall(fetchMock);
    expect(url.href).toBe(passthrough.messagesUrl);
    expect(init.headers).toMatchObject({ Authorization: "pt-token" });
    expect(lastBody(fetchMock)).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511988887777",
      type: "text",
      text: { body: "hi" },
    });

    await client.markRead("1234567", "wamid.IN", { typing: true });
    expect(lastCall(fetchMock).url.href).toBe(passthrough.messagesUrl);
  });

  it("refuses every Graph-only call before any request leaves", async () => {
    const fetchMock = stubFetch({});
    const client = new MetaCloudClient({ ...CONFIG, passthrough });
    await expect(client.getMediaUrl("media-1")).rejects.toBeInstanceOf(PassthroughUnsupportedError);
    await expect(client.downloadMedia("https://lookaside.example/m")).rejects.toBeInstanceOf(
      PassthroughUnsupportedError,
    );
    await expect(client.listTemplates("waba-1")).rejects.toBeInstanceOf(
      PassthroughUnsupportedError,
    );
    await expect(client.registerNumber("pn-1", "123456")).rejects.toBeInstanceOf(
      PassthroughUnsupportedError,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses with the message the caller chose", async () => {
    stubFetch({});
    const client = new MetaCloudClient({
      ...CONFIG,
      passthrough: { ...passthrough, unsupportedMessage: "Not on this number yet." },
    });
    await expect(client.getPhoneNumber("pn-1")).rejects.toThrow("Not on this number yet.");
  });
});
