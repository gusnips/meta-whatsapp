import { afterEach, describe, expect, it, vi } from "vitest";
import { MetaCloudApiError } from "./errors.ts";
import { EmbeddedSignupError, completeEmbeddedSignup, registrationPinFor } from "./signup.ts";

/**
 * Pinned from the node:crypto version this replaced (createHmac, then
 * digest.readUInt32BE(0) % 1_000_000). Numbers registered with that version
 * keep their PIN only while these hold.
 */
describe("registrationPinFor", () => {
  it.each([
    ["test-app-secret", "106540352242922", "499095"],
    ["test-app-secret", "106540352242932", "027235"],
    ["s", "1", "614051"],
    ["0123456789abcdef0123456789abcdef", "987654321098765", "336084"],
  ])("derives the same PIN as before for secret %j and number %s", async (secret, id, pin) => {
    await expect(registrationPinFor(secret, id)).resolves.toBe(pin);
  });
});

const APP = { appId: "app-1", appSecret: "test-app-secret", graphVersion: "v23.0" };
const SIGNUP = { code: "code-1", wabaId: "waba-1", phoneNumberId: "106540352242922" };

type Route = (url: URL, init: RequestInit) => unknown;

/** A fake Graph: each request goes to the first route whose key matches "METHOD /path". */
function stubGraph(routes: Record<string, Route | unknown>) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const key = `${init.method ?? "GET"} ${url.pathname.replace("/v23.0", "")}`;
    if (!(key in routes)) throw new Error(`unexpected request ${key}`);
    const route = routes[key];
    const answer = typeof route === "function" ? route(url, init) : route;
    if (answer instanceof Response) return answer;
    return Response.json(answer);
  });
  vi.stubGlobal("fetch", fetchMock);
  const requests = () =>
    fetchMock.mock.calls.map(([input, init]) => {
      const url = new URL(String(input));
      return `${init?.method ?? "GET"} ${url.pathname.replace("/v23.0", "")}`;
    });
  return { fetchMock, requests };
}

const NUMBER = {
  verified_name: "Acme",
  display_phone_number: "+1 650-555-1234",
  name_status: "APPROVED",
};

function graphFor(platform: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    "GET /oauth/access_token": (url: URL) => {
      expect(url.searchParams.get("client_id")).toBe("app-1");
      expect(url.searchParams.get("client_secret")).toBe("test-app-secret");
      expect(url.searchParams.get("code")).toBe("code-1");
      return { access_token: "business-token", token_type: "bearer" };
    },
    "GET /waba-1/phone_numbers": { data: [{ id: "106540352242922" }] },
    "GET /106540352242922": (url: URL) =>
      url.searchParams.get("fields") === "platform_type,is_on_biz_app" ? platform : NUMBER,
    "POST /waba-1/subscribed_apps": { success: true },
    "POST /106540352242922/register": { success: true },
    ...extra,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("completeEmbeddedSignup", () => {
  it("registers a number not yet on Cloud API with the derived PIN, using the business token", async () => {
    const { fetchMock, requests } = stubGraph(graphFor({ platform_type: "NOT_APPLICABLE" }));

    const result = await completeEmbeddedSignup(APP, SIGNUP);

    expect(result).toMatchObject({
      accessToken: "business-token",
      wabaId: "waba-1",
      phoneNumberId: "106540352242922",
      number: { verifiedName: "Acme", displayPhoneNumber: "+1 650-555-1234" },
      platform: { registered: false, onBusinessApp: false },
    });
    expect(requests()).toEqual([
      "GET /oauth/access_token",
      "GET /waba-1/phone_numbers",
      "GET /106540352242922",
      "GET /106540352242922",
      "POST /waba-1/subscribed_apps",
      "POST /106540352242922/register",
    ]);
    const register = fetchMock.mock.calls.at(-1)?.[1];
    expect(JSON.parse(String(register?.body))).toEqual({
      messaging_product: "whatsapp",
      pin: "499095",
    });
    expect(register?.headers).toMatchObject({ Authorization: "Bearer business-token" });
    // The app secret only ever goes to the code exchange.
    const secretRequests = fetchMock.mock.calls.filter(([input]) =>
      String(input).includes("test-app-secret"),
    );
    expect(secretRequests).toHaveLength(1);
  });

  it("never registers a number that stays on the WhatsApp Business app", async () => {
    const { requests } = stubGraph(graphFor({ is_on_biz_app: true, platform_type: "CLOUD_API" }));

    const result = await completeEmbeddedSignup(APP, SIGNUP);

    expect(result.platform).toEqual({ registered: true, onBusinessApp: true });
    expect(requests()).not.toContain("POST /106540352242922/register");
    expect(requests()).toContain("POST /waba-1/subscribed_apps");
  });

  it("lets beforeSubscribe refuse the number before anything is subscribed", async () => {
    const { requests } = stubGraph(graphFor({ platform_type: "NOT_APPLICABLE" }));
    const full = new Error("plan full");
    const seen: string[] = [];

    const failure = completeEmbeddedSignup(APP, SIGNUP, {
      beforeSubscribe: (signup) => {
        seen.push(`${signup.phoneNumberId} ${signup.number.displayPhoneNumber}`);
        throw full;
      },
    });

    await expect(failure).rejects.toBe(full);
    expect(seen).toEqual(["106540352242922 +1 650-555-1234"]);
    expect(requests()).not.toContain("POST /waba-1/subscribed_apps");
    expect(requests()).not.toContain("POST /106540352242922/register");
  });

  it("subscribes after beforeSubscribe resolves", async () => {
    const { requests } = stubGraph(graphFor({ platform_type: "CLOUD_API" }));
    await completeEmbeddedSignup(APP, SIGNUP, { beforeSubscribe: async () => {} });
    expect(requests()).toContain("POST /waba-1/subscribed_apps");
  });

  it("takes the only number of the WABA when the browser named none", async () => {
    stubGraph(graphFor({ platform_type: "CLOUD_API" }));
    const result = await completeEmbeddedSignup(APP, { code: "code-1", wabaId: "waba-1" });
    expect(result.phoneNumberId).toBe("106540352242922");
  });

  it.each([
    [{ ...SIGNUP, phoneNumberId: "999" }, [{ id: "106540352242922" }], "number_not_on_waba"],
    [{ code: "code-1", wabaId: "waba-1" }, [], "waba_has_no_number"],
    [{ code: "code-1", wabaId: "waba-1" }, [{ id: "1" }, { id: "2" }], "waba_has_several_numbers"],
  ])(
    "refuses a number that does not match the account picked (%j)",
    async (input, data, reason) => {
      const { requests } = stubGraph(graphFor({}, { "GET /waba-1/phone_numbers": { data } }));
      const failure = completeEmbeddedSignup(APP, input);
      await expect(failure).rejects.toBeInstanceOf(EmbeddedSignupError);
      await expect(failure).rejects.toMatchObject({ step: "number", reason });
      expect(requests()).not.toContain("POST /waba-1/subscribed_apps");
    },
  );

  it("says the exchange failed when Meta refuses the code, keeping Meta's error as the cause", async () => {
    stubGraph({
      "GET /oauth/access_token": Response.json(
        { error: { code: 100, message: "This authorization code has expired." } },
        { status: 400 },
      ),
    });
    const error = await completeEmbeddedSignup(APP, SIGNUP).catch((e: unknown) => e);
    if (!(error instanceof EmbeddedSignupError)) throw new Error("expected an EmbeddedSignupError");
    expect(error).toMatchObject({ step: "exchange", reason: "meta_error" });
    expect(error.cause).toBeInstanceOf(MetaCloudApiError);
    expect(error.message).toContain("authorization code has expired");
  });

  it.each([
    [
      "subscribe",
      { "POST /waba-1/subscribed_apps": Response.json({ error: { code: 200 } }, { status: 403 }) },
    ],
    [
      "register",
      {
        "POST /106540352242922/register": Response.json(
          { error: { code: 133005 } },
          { status: 400 },
        ),
      },
    ],
    [
      "number",
      { "GET /waba-1/phone_numbers": Response.json({ error: { code: 1 } }, { status: 500 }) },
    ],
  ])("names the %s step when Meta refuses it", async (step, failingRoute) => {
    stubGraph(graphFor({ platform_type: "NOT_APPLICABLE" }, failingRoute));
    await expect(completeEmbeddedSignup(APP, SIGNUP)).rejects.toMatchObject({
      step,
      reason: "meta_error",
    });
  });
});
